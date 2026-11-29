// The Tail Durable Object: one per project (idFromName(projectId)). Browsers connect through GET /api/tail
// (worker/tail.ts); ingest hands it each request's rows while tail_state says someone is listening. Hibernatable
// WebSockets: each socket's filter is kept in its attachment, so the object can sleep between rows. The logic
// (rings, matching, outboxes) is worker/lib/tail/hub.ts; this file wires it to sockets, storage, D1 and the alarm.
import { DurableObject } from 'cloudflare:workers'
import type { Row } from '../shared/query/match'
import { Hub, type Client, type SavedFilter } from './lib/tail/hub'
import { planTail, setTailUntil, TAIL_REFRESH_MS } from './lib/tail/gate'
import { TAIL_SIGNALS, type TailSignal } from './lib/tail/protocol'
import { LIVE_TOKEN_SQL } from './lib/cli-tokens'
import { TOKEN_SESSION_PREFIX } from './tail'

/** Sockets per project. */
export const MAX_SOCKETS = 50
/** Rows matched within this window go out in one frame per socket. */
const FLUSH_MS = 200
/** Workers caps a socket attachment at 2 KiB; a bigger filter goes to storage. */
const ATTACHMENT_MAX = 2000
/** Close code for a socket whose session has ended (signed out, expired, disabled). */
export const SESSION_ENDED = 4401
/** Clients ping every 25 s (answered by the runtime); a socket silent for longer than this is a dead one. */
export const STALE_MS = 75_000

type Attachment = { id: string; session: string; at: number; filter?: SavedFilter; stored?: true }

export class Tail extends DurableObject<Env> {
  private hub = new Hub()
  private clients = new Map<WebSocket, Client>()
  private projectId: string | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // keepalive answered by the runtime, without waking the object
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    void ctx.blockConcurrencyWhile(async () => {
      this.projectId = (await ctx.storage.get<string>('project')) ?? null
      const now = Date.now()
      for (const s of TAIL_SIGNALS) {
        const n = (await ctx.storage.get<number>(`ring:${s}:n`)) ?? 0
        if (!n) continue
        const keys = Array.from({ length: n }, (_, i) => `ring:${s}:${i}`)
        const got = await ctx.storage.get<[number, string][]>(keys)
        this.hub.rings[s].restore(keys.map((k) => got.get(k) ?? []), now)
      }
    })
  }

  /** The WebSocket upgrade, already authenticated and scoped by the route. */
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return Response.json({ error: 'upgrade_required' }, { status: 426 })
    const project = req.headers.get('x-tail-project')
    const session = req.headers.get('x-tail-session')
    if (!project || !session) return Response.json({ error: 'bad_request' }, { status: 400 })
    if (this.projectId !== project) {
      this.projectId = project
      await this.ctx.storage.put('project', project)
    }
    if (this.open().length >= MAX_SOCKETS) return Response.json({ error: 'too_many_tails' }, { status: 429 })
    const [client, server] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ id: crypto.randomUUID(), session, at: Date.now() } satisfies Attachment)
    this.clients.set(server, this.hub.add((f) => server.send(f)))
    if (this.open().length === 1) await this.settle()
    else if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + TAIL_REFRESH_MS)
    return new Response(null, { status: 101, webSocket: client })
  }

  /** From ingest (RPC): one request's valid rows. */
  async ingest(signal: TailSignal, rows: Row[]): Promise<void> {
    if (!TAIL_SIGNALS.includes(signal) || !Array.isArray(rows)) return
    await this.rebuild()
    if (this.hub.ingest(signal, rows, Date.now()) && !this.timer)
      this.timer = setTimeout(() => {
        this.timer = null
        this.hub.flush()
      }, FLUSH_MS)
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    await this.rebuild()
    const c = this.clients.get(ws)
    if (!c) return
    const saved = this.hub.message(c, message, Date.now())
    if (saved) await this.saveFilter(ws, saved)
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    await this.drop(ws)
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason)
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.drop(ws)
  }

  /**
   * While sockets are open: keep tail_until ahead, end dead sockets and those whose session is gone, save the rings.
   * After the last one closes: the same until the linger ends, then tail_until 0 and the rings saved a last time.
   */
  async alarm() {
    try {
      const sockets = this.open()
      if (sockets.length) {
        await this.sweepStale(sockets)
        await this.checkSessions(this.open())
      }
      await this.settle()
    } catch (e) {
      console.error('tail alarm', e)
      await this.ctx.storage.setAlarm(Date.now() + TAIL_REFRESH_MS)
    }
  }

  // --- internals ---

  /** Sockets not yet closing. */
  private open() {
    return this.ctx.getWebSockets().filter((w) => w.readyState === WebSocket.OPEN)
  }

  /** After hibernation the hub is empty: rebuild its clients from the sockets' attachments (no replay). */
  private async rebuild() {
    for (const ws of this.ctx.getWebSockets()) {
      if (this.clients.has(ws)) continue
      const a = ws.deserializeAttachment() as Attachment | null
      const saved = a?.stored ? ((await this.ctx.storage.get<SavedFilter>(`filter:${a.id}`)) ?? null) : (a?.filter ?? null)
      this.clients.set(ws, this.hub.add((f) => ws.send(f), saved))
    }
  }

  private async saveFilter(ws: WebSocket, filter: SavedFilter) {
    const a = ws.deserializeAttachment() as Attachment
    const next: Attachment = { id: a.id, session: a.session, at: a.at, filter }
    if (JSON.stringify(next).length <= ATTACHMENT_MAX) {
      ws.serializeAttachment(next)
      if (a.stored) await this.ctx.storage.delete(`filter:${a.id}`)
    } else {
      await this.ctx.storage.put(`filter:${a.id}`, filter)
      ws.serializeAttachment({ id: a.id, session: a.session, at: a.at, stored: true } satisfies Attachment)
    }
  }

  private async drop(ws: WebSocket) {
    const c = this.clients.get(ws)
    if (c) this.hub.remove(c)
    this.clients.delete(ws)
    const a = ws.deserializeAttachment() as Attachment | null
    if (a?.stored) await this.ctx.storage.delete(`filter:${a.id}`)
    if (!this.open().some((w) => w !== ws)) await this.settle(true)
  }

  /**
   * tail_until, the alarm and the linger after a change (planTail): sockets open, the last one closing (`closing`),
   * or the alarm. The rings are saved every time.
   */
  private async settle(closing = false) {
    const now = Date.now()
    const plan = planTail(this.open().length, (await this.ctx.storage.get<number>('linger')) ?? null, now, closing)
    if (this.projectId) await setTailUntil(this.env.DB, this.projectId, plan.tailUntil, now).catch((e) => console.error('tail_state', e))
    if (plan.lingerUntil === null) await this.ctx.storage.delete('linger')
    else await this.ctx.storage.put('linger', plan.lingerUntil)
    await this.persist()
    if (plan.alarmAt === null) await this.ctx.storage.deleteAlarm()
    else await this.ctx.storage.setAlarm(plan.alarmAt)
  }

  /** The rings to storage, when they changed: a few ~1 MB values per signal. */
  private async persist() {
    const now = Date.now()
    for (const s of TAIL_SIGNALS) {
      const ring = this.hub.rings[s]
      if (!ring.dirty) continue
      ring.dirty = false
      const chunks = ring.snapshot(now)
      const old = (await this.ctx.storage.get<number>(`ring:${s}:n`)) ?? 0
      const put: Record<string, unknown> = { [`ring:${s}:n`]: chunks.length }
      chunks.forEach((c, i) => (put[`ring:${s}:${i}`] = c))
      await this.ctx.storage.put(put)
      const stale = Array.from({ length: Math.max(0, old - chunks.length) }, (_, i) => `ring:${s}:${chunks.length + i}`)
      if (stale.length) await this.ctx.storage.delete(stale)
    }
  }

  /** Closes sockets that stopped pinging (a client that vanished without a close frame). */
  private async sweepStale(sockets: WebSocket[]) {
    const now = Date.now()
    for (const ws of sockets) {
      const a = ws.deserializeAttachment() as Attachment | null
      const last = Math.max(this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0, a?.at ?? 0)
      if (now - last <= STALE_MS) continue
      try {
        ws.close(1001, 'no ping')
      } catch {
        // already closing
      }
      await this.drop(ws)
    }
  }

  /** Closes sockets whose session (or CLI token) no longer exists, has expired or been revoked, or whose user is disabled. */
  private async checkSessions(sockets: WebSocket[]) {
    const bySession = new Map<string, WebSocket[]>()
    for (const ws of sockets) {
      const a = ws.deserializeAttachment() as Attachment | null
      if (!a) continue
      bySession.set(a.session, [...(bySession.get(a.session) ?? []), ws])
    }
    const ids = [...bySession.keys()]
    if (!ids.length) return
    const live = new Set<string>()
    const sessions = ids.filter((id) => !id.startsWith(TOKEN_SESSION_PREFIX))
    const tokens = ids.filter((id) => id.startsWith(TOKEN_SESSION_PREFIX)).map((id) => id.slice(TOKEN_SESSION_PREFIX.length))
    const SESSION_SQL = 'SELECT s.id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id IN (%s) AND s.expires_at > ? AND u.disabled_at IS NULL'
    for (const [list, sql, prefix] of [[sessions, SESSION_SQL, ''], [tokens, LIVE_TOKEN_SQL, TOKEN_SESSION_PREFIX]] as const)
      for (let i = 0; i < list.length; i += 50) {
        const part = list.slice(i, i + 50)
        const r = await this.env.DB.prepare(sql.replace('%s', part.map(() => '?').join(', ')))
          .bind(...part, Date.now())
          .all<{ id: string }>()
        for (const row of r.results) live.add(prefix + row.id)
      }
    for (const [id, list] of bySession)
      if (!live.has(id))
        for (const ws of list) {
          try {
            ws.close(SESSION_ENDED, 'session ended')
          } catch {
            // already closing
          }
          await this.drop(ws)
        }
  }
}
