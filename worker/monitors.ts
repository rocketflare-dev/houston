// Monitors API (session required; any signed-in user may create, edit, mute and delete, like saved queries) and the
// channel list for the picker. Channel writes are admin only (worker/admin.ts mounts `channelAdmin`): channels hold
// webhook secrets and decide who gets mailed. `?project=<id|slug>` on every monitor route.
import { Hono, type Context } from 'hono'
import type { AppEnv } from './auth'
import { evalWindow, evaluate, monitorSpecSchema, type MonitorSpec } from '../shared/monitors'
import { querySchema } from '../shared/query/ast'
import { basinConfig, basinQuery, BasinError, ERROR_STATUS, recordQuery } from './lib/basin'
import { compileHistogram, CompileError } from './lib/query/compile'
import { getProject } from './lib/projects'
import { adminView, channelConfig, channelInputSchema, publicView } from './lib/monitors/channels'
import { deliver, testMessage } from './lib/monitors/notify'
import { measure } from './lib/monitors/run'
import {
  createChannel,
  createMonitor,
  deleteChannel,
  deleteMonitor,
  getChannel,
  getMonitor,
  listChannels,
  listEvents,
  listGroups,
  listMonitors,
  setMuted,
  unknownChannels,
  updateChannel,
  updateMonitor,
  type Monitor,
} from './lib/monitors/store'
import { appOrigin } from './lib/auth-utils'

type Vars = AppEnv & { Variables: AppEnv['Variables'] & { projectId: string } }

/** Muted with no end. */
export const MUTE_FOREVER = 8_640_000_000_000_000
const MAX_MUTE_MS = 30 * 86400_000
/** Preview chart lengths, hours. */
const SERIES_HOURS = [1, 3, 6, 12, 24]
/** A preview chart has at most this many windows (a 1-minute monitor charts 6 hours at most). */
const MAX_SERIES_BUCKETS = 360

const issues = (e: { issues: { path: PropertyKey[]; message: string }[] }) => e.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }))
const body = <T,>(c: Context) => c.req.json<T>().catch(() => ({}) as T)

/** The spec from a body, or a 400. `preview`: name and channels optional. */
async function parseSpec(c: Context<Vars>, raw: unknown, preview = false): Promise<{ ok: true; spec: MonitorSpec } | { ok: false; res: Response }> {
  const input = preview && raw && typeof raw === 'object' ? { name: 'preview', ...raw, channelIds: [] } : raw
  const p = monitorSpecSchema.safeParse(input)
  if (!p.success) return { ok: false, res: c.json({ error: 'invalid_monitor', issues: issues(p.error) }, 400) }
  if (!preview) {
    const unknown = await unknownChannels(c.env.DB, p.data.channelIds)
    if (unknown.length) return { ok: false, res: c.json({ error: 'unknown_channel', issues: unknown.map((id) => ({ path: 'channelIds', message: `no channel ${id}` })) }, 400) }
  }
  return { ok: true, spec: p.data }
}

export const monitors = new Hono<Vars>()

monitors.use('*', async (c, next) => {
  const ref = c.req.query('project')
  const p = ref ? await getProject(c.env.DB, ref) : null
  if (!p) return c.json({ error: ref ? 'project_not_found' : 'project_required' }, ref ? 404 : 400)
  c.set('projectId', p.id)
  await next()
})

monitors.onError((e, c) => {
  if (e instanceof BasinError) return c.json({ error: e.kind, message: e.message }, ERROR_STATUS[e.kind])
  if (e instanceof CompileError) return c.json({ error: 'invalid_monitor', message: e.message }, 400)
  console.error('monitors', e)
  return c.json({ error: 'internal' }, 500)
})

const found = async (c: Context<Vars>): Promise<Monitor | null> => getMonitor(c.env.DB, c.get('projectId'), c.req.param('id')!)
const notFound = (c: Context) => c.json({ error: 'not_found' }, 404)
const waitUntil = (c: Context) => (p: Promise<unknown>) => c.executionCtx.waitUntil(p)

monitors.get('/', async (c) => c.json({ monitors: await listMonitors(c.env.DB, c.get('projectId')) }))

monitors.post('/', async (c) => {
  const p = await parseSpec(c, await body(c))
  if (!p.ok) return p.res
  return c.json({ monitor: await createMonitor(c.env.DB, c.get('projectId'), p.spec, c.get('user').id) }, 201)
})

// body { spec }: evaluates an unsaved spec now, as a new monitor would be (no state is read or written)
monitors.post('/test', async (c) => {
  const p = await parseSpec(c, (await body<{ spec?: unknown }>(c)).spec, true)
  if (!p.ok) return p.res
  return c.json(await test(c, p.spec, new Map()))
})

// body { spec, hours }: the value per window over the last hours, for the editor's chart
monitors.post('/series', async (c) => {
  const b = await body<{ spec?: unknown; hours?: unknown }>(c)
  const p = await parseSpec(c, b.spec, true)
  if (!p.ok) return p.res
  return series(c, p.spec, b.hours)
})

monitors.get('/:id', async (c) => {
  const m = await found(c)
  if (!m) return notFound(c)
  return c.json({ monitor: m, groups: await listGroups(c.env.DB, m.id) })
})

// the whole spec; the monitor is due at once
monitors.put('/:id', async (c) => {
  const p = await parseSpec(c, await body(c))
  if (!p.ok) return p.res
  const m = await updateMonitor(c.env.DB, c.get('projectId'), c.req.param('id'), p.spec)
  return m ? c.json({ monitor: m }) : notFound(c)
})

monitors.delete('/:id', async (c) => ((await deleteMonitor(c.env.DB, c.get('projectId'), c.req.param('id'))) ? c.json({ ok: true }) : notFound(c)))

// body { forMs? }: no notifications for that long (absent: until unmuted); evaluation goes on
monitors.post('/:id/mute', async (c) => {
  const { forMs } = await body<{ forMs?: unknown }>(c)
  if (forMs !== undefined && !(Number.isInteger(forMs) && (forMs as number) > 0 && (forMs as number) <= MAX_MUTE_MS)) return c.json({ error: 'invalid_mute' }, 400)
  const until = forMs === undefined ? MUTE_FOREVER : Date.now() + (forMs as number)
  if (!(await setMuted(c.env.DB, c.get('projectId'), c.req.param('id'), until))) return notFound(c)
  return c.json({ monitor: await found(c) })
})

monitors.post('/:id/unmute', async (c) => {
  if (!(await setMuted(c.env.DB, c.get('projectId'), c.req.param('id'), null))) return notFound(c)
  return c.json({ monitor: await found(c) })
})

// evaluates now against the monitor's current state, without changing it: what the next run would do
monitors.post('/:id/test', async (c) => {
  const m = await found(c)
  if (!m) return notFound(c)
  const prev = new Map((await listGroups(c.env.DB, m.id)).map((g) => [g.key, g] as const))
  return c.json(await test(c, m, prev, m.mutedUntil !== null && m.mutedUntil > Date.now()))
})

// ?limit= (≤ 200) &before=<ms>: newest first
monitors.get('/:id/events', async (c) => {
  const m = await found(c)
  if (!m) return notFound(c)
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit')) || 100))
  const before = Number(c.req.query('before')) || undefined
  return c.json({ events: await listEvents(c.env.DB, m.id, limit, before) })
})

// ?hours=
monitors.get('/:id/series', async (c) => {
  const m = await found(c)
  if (!m) return notFound(c)
  return series(c, m, c.req.query('hours'))
})

async function test(c: Context<Vars>, m: MonitorSpec, prev: Parameters<typeof evaluate>[1], muted = false) {
  const now = Date.now()
  const r = await measure(c.env, c.get('projectId'), m, now, waitUntil(c))
  const e = evaluate(m, prev, r, now, muted)
  const groups = [...e.groups].filter(([, g]) => g).map(([key, g]) => ({ key, value: g!.value, state: g!.state }))
  return { window: r.window, state: e.state, value: e.value, groups, transitions: e.transitions, notices: e.notices.length, truncated: r.truncated, meta: { ms: r.ms, bytesScanned: r.bytesScanned } }
}

/** Buckets the size of the window, so each bar is what one evaluation would see. */
async function series(c: Context<Vars>, m: MonitorSpec, hoursRaw: unknown) {
  const hours = Number(hoursRaw ?? 3)
  if (!SERIES_HOURS.includes(hours)) return c.json({ error: 'invalid_hours' }, 400)
  const now = Date.now()
  const { to } = evalWindow(now, m.windowMs)
  const span = Math.min(hours * 3_600_000, m.windowMs * MAX_SERIES_BUCKETS)
  const from = to - Math.ceil(span / m.windowMs) * m.windowMs
  const q = querySchema.parse({ signal: m.signal, timeRange: { from, to }, filters: m.filters, ...(m.search && { search: m.search }), agg: m.agg, ...(m.groupBy && { groupBy: [m.groupBy] }) })
  const h = compileHistogram(q, { projectId: c.get('projectId'), now, namespace: c.env.BASIN_NAMESPACE || 'houston' }, (to - from) / m.windowMs)
  const projectId = c.get('projectId')
  try {
    const r = await basinQuery(basinConfig(c.env), h.sql)
    c.executionCtx.waitUntil(recordQuery(c.env.DB, { projectId, kind: 'monitor_series', ms: r.ms, bytesScanned: r.bytesScanned, filesScanned: r.filesScanned, rows: r.rows.length, error: null }).catch((e) => console.error('query_stats', e)))
    return c.json({ buckets: r.rows, bucketSeconds: h.bucketSeconds, topN: h.topN, meta: { ms: r.ms, bytesScanned: r.bytesScanned, from, to } })
  } catch (e) {
    if (e instanceof BasinError && e.kind !== 'not_configured')
      c.executionCtx.waitUntil(recordQuery(c.env.DB, { projectId, kind: 'monitor_series', ms: e.ms, bytesScanned: 0, filesScanned: 0, rows: 0, error: e.kind }).catch((err) => console.error('query_stats', err)))
    throw e
  }
}

// --- channels ---

/** GET /api/channels: every signed-in user, for the picker (no addresses, no webhooks). */
export const channelList = new Hono<AppEnv>()
channelList.get('/', async (c) => c.json({ channels: (await listChannels(c.env.DB)).map(publicView) }))

/** /api/admin/channels: admins only (the admin router 404s everyone else). */
export const channelAdmin = new Hono<AppEnv>()

channelAdmin.get('/', async (c) => c.json({ channels: (await listChannels(c.env.DB)).map(adminView) }))

channelAdmin.post('/', async (c) => {
  const p = channelInputSchema.safeParse(await body(c))
  if (!p.success) return c.json({ error: 'invalid_channel', issues: issues(p.error) }, 400)
  const config = channelConfig(p.data.config)
  if (typeof config === 'string') return c.json({ error: config }, 400)
  return c.json({ channel: adminView(await createChannel(c.env.DB, p.data.name, config, c.get('user').id)) }, 201)
})

// the whole channel; a Slack channel sent without a url keeps its webhook
channelAdmin.put('/:id', async (c) => {
  const old = await getChannel(c.env.DB, c.req.param('id'))
  if (!old) return notFound(c)
  const p = channelInputSchema.safeParse(await body(c))
  if (!p.success) return c.json({ error: 'invalid_channel', issues: issues(p.error) }, 400)
  const config = channelConfig(p.data.config, old.config)
  if (typeof config === 'string') return c.json({ error: config }, 400)
  const ch = await updateChannel(c.env.DB, old.id, { name: p.data.name, config })
  return ch ? c.json({ channel: adminView(ch) }) : notFound(c)
})

channelAdmin.delete('/:id', async (c) => ((await deleteChannel(c.env.DB, c.req.param('id'))) ? c.json({ ok: true }) : notFound(c)))

channelAdmin.post('/:id/test', async (c) => {
  const ch = await getChannel(c.env.DB, c.req.param('id'))
  if (!ch) return notFound(c)
  try {
    const r = await deliver(c.env, ch, testMessage(ch, appOrigin(c.env.APP_URL, c.req.url)))
    return c.json({ ok: true, result: r })
  } catch (e) {
    console.error('channel test', ch.id, (e as Error).message)
    return c.json({ error: 'send_failed', message: (e as Error).message }, 502)
  }
})
