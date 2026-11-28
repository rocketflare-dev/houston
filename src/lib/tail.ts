// The live tail's socket (GET /api/tail; protocol in worker/lib/tail/protocol.ts): connects, sends the filter, acks
// rows, keeps the page's rows (newest first, capped), holds them while paused or scrolled away, and reconnects with
// backoff. React reads it through useTail().
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { QueryInput } from '../../shared/query/ast'
import { backoffMs, fingerprint, hold, prepend, RateMeter, type Keyed, type TailRow } from '../../shared/tail'
import { api } from './api'
import { useSession } from '../store/session'

export type TailStatus = 'connecting' | 'live' | 'reconnecting' | 'signed_out'

export type TailView = {
  status: TailStatus
  /** when the next reconnect attempt is due */
  retryAt: number | null
  rows: Keyed[]
  /** rows waiting while paused or scrolled away */
  held: number
  /** matching rows per second, last 10 s */
  rate: number
  /** rows lost: the server's hold overflowed, or the page's */
  dropped: number
  /** the server is holding rows back until this page catches up */
  lagging: boolean
  /** buffered rows the current filter started with */
  replayed: number | null
  error: string | null
}

const EMPTY: TailView = { status: 'connecting', retryAt: null, rows: [], held: 0, rate: 0, dropped: 0, lagging: false, replayed: null, error: null }
/** Close code the server uses when the session has ended. */
const SESSION_ENDED = 4401
const PING_MS = 25_000
/** No frame (a pong at least) for this long: the connection is dead. */
const SILENT_MS = 70_000
/** Rows are put on the page at most this often. */
const COMMIT_MS = 150

export class TailClient {
  private ws: WebSocket | null = null
  private stopped = false
  private seq = 0
  private query: QueryInput | null = null
  private attempt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private commitTimer: ReturnType<typeof setTimeout> | null = null
  private lastSeen = 0
  private nextKey = 1
  private rows: Keyed[] = []
  private incoming: Keyed[] = []
  private held: Keyed[] = []
  private holding = false
  private meter = new RateMeter()
  private dropped = 0
  /** after a reconnect, the replay repeats rows already on the page: the first `dedupeLeft` are checked */
  private resumed = false
  private dedupe: Set<string> | null = null
  private dedupeLeft = 0
  /** replayed rows still to come for the current filter: they don't count towards the rate */
  private replayLeft = 0
  private view: TailView = EMPTY
  private listeners = new Set<() => void>()

  constructor(private project: string) {}

  subscribe = (on: () => void) => {
    this.listeners.add(on)
    return () => this.listeners.delete(on)
  }
  getView = () => this.view

  start() {
    this.connect()
    this.pingTimer = setInterval(() => {
      const ws = this.ws
      if (ws?.readyState !== WebSocket.OPEN) return
      if (Date.now() - this.lastSeen > SILENT_MS) ws.close()
      else ws.send('ping')
      this.emit()
    }, PING_MS)
    // the rate decays even when nothing arrives
    const tick = setInterval(() => this.emit(), 1000)
    const stop = this.stop
    this.stop = () => {
      clearInterval(tick)
      stop()
    }
  }

  stop = () => {
    this.stopped = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.pingTimer) clearInterval(this.pingTimer)
    if (this.commitTimer) clearTimeout(this.commitTimer)
    this.ws?.close(1000)
    this.ws = null
  }

  /** A new filter: the page starts over with the buffered rows that match. */
  setQuery(q: QueryInput) {
    if (JSON.stringify(q) === JSON.stringify(this.query)) return
    this.query = q
    this.rows = []
    this.incoming = []
    this.held = []
    this.dropped = 0
    this.resumed = false
    this.meter.reset()
    this.patch({ lagging: false, replayed: null, error: null })
    this.sendFilter()
  }

  setHolding(h: boolean) {
    this.holding = h
    if (!h) this.release()
  }

  /** Held rows onto the page. */
  release() {
    if (this.held.length) {
      this.incoming.push(...this.held)
      this.held = []
    }
    this.commit()
  }

  retryNow() {
    if (this.ws || this.stopped) return
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.connect()
  }

  // --- internals ---

  private connect() {
    this.retryTimer = null
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${location.host}/api/tail?project=${encodeURIComponent(this.project)}`)
    this.ws = ws
    let opened = false
    this.patch({ status: this.view.status === 'reconnecting' ? 'reconnecting' : 'connecting', retryAt: null })
    ws.onopen = () => {
      opened = true
      this.attempt = 0
      this.lastSeen = Date.now()
      this.sendFilter()
    }
    ws.onmessage = (e) => this.onFrame(e.data)
    ws.onclose = (e) => {
      if (this.ws === ws) this.ws = null
      if (this.stopped) return
      if (e.code === SESSION_ENDED) return this.signedOut()
      this.resumed = this.rows.length + this.held.length > 0
      this.attempt++
      const delay = backoffMs(this.attempt)
      this.patch({ status: 'reconnecting', retryAt: Date.now() + delay, lagging: false })
      this.retryTimer = setTimeout(() => this.connect(), delay)
      // a handshake that never opened may be a lost session (the upgrade answers 401, which a socket can't see)
      if (!opened)
        void api<{ user: unknown }>('/auth/me')
          .then((r) => !r.user && this.signedOut())
          .catch(() => {})
    }
  }

  private signedOut() {
    this.stop()
    this.patch({ status: 'signed_out', retryAt: null })
    void useSession.getState().load()
  }

  private sendFilter() {
    const ws = this.ws
    if (!this.query || ws?.readyState !== WebSocket.OPEN) return
    this.seq++
    ws.send(JSON.stringify({ type: 'filter', seq: this.seq, query: this.query }))
  }

  private onFrame(data: unknown) {
    this.lastSeen = Date.now()
    if (typeof data !== 'string' || data === 'pong') return
    let m: Record<string, unknown>
    try {
      m = JSON.parse(data)
    } catch {
      return
    }
    if (m.type === 'rows' && typeof m.n === 'number') this.ws?.send(JSON.stringify({ type: 'ack', n: m.n }))
    if (m.seq !== undefined && m.seq !== this.seq) return
    switch (m.type) {
      case 'ready': {
        const replayed = Number(m.replayed) || 0
        this.replayLeft = replayed
        if (this.resumed) {
          this.dedupe = new Set([...this.rows, ...this.held, ...this.incoming].map((x) => fingerprint(x.row)))
          this.dedupeLeft = replayed
          this.resumed = false
          this.patch({ status: 'live', error: null })
        } else this.patch({ status: 'live', replayed, error: null })
        break
      }
      case 'rows': {
        let rows = (m.rows as TailRow[]) ?? []
        if (this.dedupeLeft > 0 && this.dedupe) {
          const head = rows.slice(0, this.dedupeLeft)
          this.dedupeLeft -= head.length
          rows = [...head.filter((r) => !this.dedupe!.has(fingerprint(r))), ...rows.slice(head.length)]
          if (!this.dedupeLeft) this.dedupe = null
        }
        const n = Array.isArray(m.rows) ? m.rows.length : 0
        const replay = Math.min(this.replayLeft, n)
        this.replayLeft -= replay
        const keyed = rows.map((row) => ({ k: this.nextKey++, row }))
        this.meter.add(Math.max(0, keyed.length - replay), Date.now())
        if (this.holding) this.dropped += hold(this.held, keyed)
        else this.incoming.push(...keyed)
        if (!this.commitTimer) this.commitTimer = setTimeout(() => this.commit(), COMMIT_MS)
        break
      }
      case 'dropped':
        this.dropped += Number(m.count) || 0
        this.emit()
        break
      case 'lagging':
        this.patch({ lagging: m.on === true })
        break
      case 'error': {
        const issues = Array.isArray(m.issues) ? (m.issues as { path: string; message: string }[]).map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ') : ''
        this.patch({ error: issues || String(m.error ?? 'error') })
        break
      }
    }
  }

  private commit() {
    if (this.commitTimer) clearTimeout(this.commitTimer)
    this.commitTimer = null
    if (this.incoming.length) {
      // each commit in time order (rows arrive per ingest request, not by ts)
      this.rows = prepend(this.rows, sortByTs(this.incoming))
      this.incoming = []
    }
    this.emit()
  }

  private patch(p: Partial<TailView>) {
    this.view = { ...this.view, ...p }
    this.emit(false)
  }

  private emit(refresh = true) {
    if (refresh) this.view = { ...this.view, rows: this.rows, held: this.held.length, rate: this.meter.rate(Date.now()), dropped: this.dropped }
    for (const on of this.listeners) on()
  }
}

const sortByTs = (list: Keyed[]) => list.slice().sort((a, b) => (String(a.row.ts) < String(b.row.ts) ? -1 : String(a.row.ts) > String(b.row.ts) ? 1 : a.k - b.k))

const noop = () => () => {}
const empty = () => EMPTY

/** One socket per project while mounted; the query and the hold follow the arguments. */
export function useTail(project: string | null, query: QueryInput, holding: boolean) {
  const [client, setClient] = useState<TailClient | null>(null)
  useEffect(() => {
    if (!project) return
    const c = new TailClient(project)
    setClient(c)
    c.start()
    return () => {
      c.stop()
      setClient(null)
    }
  }, [project])
  const qKey = JSON.stringify(query)
  useEffect(() => {
    if (client) client.setQuery(JSON.parse(qKey) as QueryInput)
  }, [client, qKey])
  useEffect(() => {
    client?.setHolding(holding)
  }, [client, holding])
  const view = useSyncExternalStore(client ? client.subscribe : noop, client ? client.getView : empty)
  return { view, client }
}
