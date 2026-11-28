// The tail's logic without Cloudflare APIs: a ring per signal and the connected clients with their filters and
// outboxes. The Durable Object (worker/tail-do.ts) feeds it ingest batches and socket frames and sends what it says.
import { compileMatcher, type Matcher, type Row } from '../../../shared/query/match'
import { Ring, RING_LIMITS, type Entry, type RingLimits } from './ring'
import { OUTBOX_LIMITS, Outbox, parseClientMessage, type OutboxLimits, type TailQuery, type TailSignal } from './protocol'

/** A filter as kept on the socket (it outlives the object's memory when it hibernates). */
export type SavedFilter = { seq: number; query: TailQuery }

export type Client = {
  send(frame: string): void
  filter: (SavedFilter & { match: Matcher }) | null
  outbox: Outbox
}

/** Most buffered rows one filter replays (the newest of them). */
export const REPLAY_MAX = 1000

export class Hub {
  readonly rings: Record<TailSignal, Ring>
  readonly clients = new Set<Client>()

  constructor(
    ringLimits: RingLimits = RING_LIMITS,
    private outboxLimits: OutboxLimits = OUTBOX_LIMITS,
  ) {
    this.rings = { logs: new Ring(ringLimits), spans: new Ring(ringLimits) }
  }

  /** A connected socket; with a saved filter when it is rebuilt after hibernation (nothing is replayed then). */
  add(send: (frame: string) => void, saved?: SavedFilter | null): Client {
    const c: Client = { send, filter: null, outbox: new Outbox(0, 'logs', this.outboxLimits) }
    if (saved) {
      try {
        c.filter = { ...saved, match: compileMatcher(saved.query) }
        c.outbox.reset(saved.seq, saved.query.signal)
      } catch {
        c.filter = null
      }
    }
    this.clients.add(c)
    return c
  }

  remove(c: Client) {
    this.clients.delete(c)
  }

  /** New rows from ingest: into the ring, and each client's matches into its outbox. True when something waits to go. */
  ingest(signal: TailSignal, rows: Row[], now: number): boolean {
    const added = this.rings[signal].push(rows, now)
    if (!added.length) return false
    let waiting = false
    for (const c of this.clients) {
      if (c.filter?.query.signal !== signal) continue
      const m = matching(added, c.filter.match)
      if (m.length) {
        c.outbox.push(m)
        waiting = true
      }
    }
    return waiting
  }

  /**
   * One frame from a client. Returns the filter to save when it changed (the caller persists it on the socket).
   * Replies (errors, ready, replayed rows) go out at once.
   */
  message(c: Client, raw: string | ArrayBuffer, now: number): SavedFilter | null {
    const p = parseClientMessage(raw)
    if (!p.ok) {
      send(c, p.reply)
      return null
    }
    const msg = p.msg
    if (msg.type === 'ack') {
      c.outbox.ack(msg.n)
      this.flush(c)
      return null
    }
    const saved: SavedFilter = { seq: msg.seq, query: msg.query }
    c.filter = { ...saved, match: compileMatcher(msg.query) }
    c.outbox.reset(msg.seq, msg.query.signal)
    const replay = matching(this.rings[msg.query.signal].entries(now), c.filter.match).slice(-REPLAY_MAX)
    send(c, JSON.stringify({ type: 'ready', seq: msg.seq, signal: msg.query.signal, replayed: replay.length }))
    c.outbox.push(replay)
    this.flush(c)
    return saved
  }

  /** Sends what each outbox lets go (one client, or all). */
  flush(only?: Client) {
    for (const c of only ? [only] : this.clients)
      for (const frame of c.outbox.drain()) send(c, frame)
  }
}

function send(c: Client, frame: string) {
  try {
    c.send(frame)
  } catch {
    // a closing socket: its close handler removes it
  }
}

function matching(entries: Entry[], match: Matcher): string[] {
  const out: string[] = []
  for (const e of entries) {
    try {
      if (match(e.row)) out.push(e.json)
    } catch {
      // a row the matcher can't read doesn't match
    }
  }
  return out
}
