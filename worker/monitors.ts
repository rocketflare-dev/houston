// Monitors API (session required; any signed-in user may create, edit, mute and delete, like saved queries) and the
// channel list for the picker. Channel writes are admin only (worker/admin.ts mounts `channelAdmin`): channels hold
// webhook secrets and decide who gets mailed. `?project=<id|slug>` on every monitor route;
// the list also takes `*`, every project.
import { Hono, type Context } from 'hono'
import type { AppEnv } from './auth'
import { monitorSpecSchema, type MonitorSpec } from '../shared/monitors'
import { BasinError, ERROR_STATUS } from './lib/basin'
import type { MonitorSeriesResponse, MonitorTestResponse } from '../shared/query/responses'
import { CompileError } from './lib/query/compile'
import { projectsOf, requireProject, type ProjectEnv } from './lib/project-scope'
import { adminView, channelConfig, channelInputSchema, publicView } from './lib/monitors/channels'
import { deliver, testMessage } from './lib/monitors/notify'
import { dryRun, series as monitorSeries, SERIES_HOURS } from './lib/monitors/measure'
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
import { appOrigin, isDevMode } from './lib/auth-utils'

/** Muted with no end. */
export const MUTE_FOREVER = 8_640_000_000_000_000
const MAX_MUTE_MS = 30 * 86400_000

const issues = (e: { issues: { path: PropertyKey[]; message: string }[] }) => e.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }))
const body = <T,>(c: Context) => c.req.json<T>().catch(() => ({}) as T)

/** The spec from a body, or a 400. `preview`: name and channels optional. */
async function parseSpec(c: Context<ProjectEnv>, raw: unknown, preview = false): Promise<{ ok: true; spec: MonitorSpec } | { ok: false; res: Response }> {
  const input = preview && raw && typeof raw === 'object' ? { name: 'preview', ...raw, channelIds: [] } : raw
  const p = monitorSpecSchema.safeParse(input)
  if (!p.success) return { ok: false, res: c.json({ error: 'invalid_monitor', issues: issues(p.error) }, 400) }
  if (!preview) {
    const unknown = await unknownChannels(c.env.DB, p.data.channelIds)
    if (unknown.length) return { ok: false, res: c.json({ error: 'unknown_channel', issues: unknown.map((id) => ({ path: 'channelIds', message: `no channel ${id}` })) }, 400) }
  }
  return { ok: true, spec: p.data }
}

export const monitors = new Hono<ProjectEnv>()

// before requireProject: it takes `*` too
monitors.get('/', async (c) => {
  const projects = await projectsOf(c)
  return projects instanceof Response ? projects : c.json({ monitors: await listMonitors(c.env.DB, projects) })
})

monitors.use('*', requireProject)

monitors.onError((e, c) => {
  if (e instanceof BasinError) return c.json({ error: e.kind, message: e.message }, ERROR_STATUS[e.kind])
  if (e instanceof CompileError) return c.json({ error: 'invalid_monitor', message: e.message }, 400)
  console.error('monitors', e)
  return c.json({ error: 'internal' }, 500)
})

const found = async (c: Context<ProjectEnv>): Promise<Monitor | null> => getMonitor(c.env.DB, c.get('projectId'), c.req.param('id')!)
const notFound = (c: Context) => c.json({ error: 'not_found' }, 404)
const waitUntil = (c: Context) => (p: Promise<unknown>) => c.executionCtx.waitUntil(p)

monitors.post('/', async (c) => {
  const p = await parseSpec(c, await body(c))
  if (!p.ok) return p.res
  return c.json({ monitor: await createMonitor(c.env.DB, c.get('projectId'), p.spec, c.get('user').id) }, 201)
})

// body { spec }: evaluates an unsaved spec now, as a new monitor would be (no state is read or written)
monitors.post('/test', async (c) => {
  const p = await parseSpec(c, (await body<{ spec?: unknown }>(c)).spec, true)
  if (!p.ok) return p.res
  return c.json((await dryRun(c.env, c.get('projectId'), p.spec, new Map(), false, Date.now(), waitUntil(c))) satisfies MonitorTestResponse)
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
  const now = Date.now()
  return c.json((await dryRun(c.env, c.get('projectId'), m, prev, m.mutedUntil !== null && m.mutedUntil > now, now, waitUntil(c))) satisfies MonitorTestResponse)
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

/** The chart: ?hours= or the body's hours, one of SERIES_HOURS (default 3). */
async function series(c: Context<ProjectEnv>, m: MonitorSpec, hoursRaw: unknown) {
  const hours = Number(hoursRaw ?? 3)
  if (!SERIES_HOURS.includes(hours)) return c.json({ error: 'invalid_hours' }, 400)
  return c.json((await monitorSeries(c.env, c.get('projectId'), m, hours, Date.now(), waitUntil(c))) satisfies MonitorSeriesResponse)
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
  const config = await channelConfig(p.data.config, undefined, isDevMode(c.env.APP_URL))
  if (typeof config === 'string') return c.json({ error: config }, 400)
  return c.json({ channel: adminView(await createChannel(c.env.DB, p.data.name, config, c.get('user').id)) }, 201)
})

// the whole channel; a Slack channel sent without a url keeps its webhook, an Echo one its key
channelAdmin.put('/:id', async (c) => {
  const old = await getChannel(c.env.DB, c.req.param('id'))
  if (!old) return notFound(c)
  const p = channelInputSchema.safeParse(await body(c))
  if (!p.success) return c.json({ error: 'invalid_channel', issues: issues(p.error) }, 400)
  const config = await channelConfig(p.data.config, old.config, isDevMode(c.env.APP_URL))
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
