// Query API (session required). The project comes from `?project=<id or slug>` and must exist. Request bodies are
// ASTs (shared/query/ast.ts), never SQL: worker/lib/query/compile.ts writes all of it.
import { Hono, type Context } from 'hono'
import type { AppEnv } from './auth'
import { canonicalField, DURATION_RE, durationMs, JSON_COLUMNS, MAX_WINDOW_MS, parseField, querySchema, SIGNALS, type Query, type Signal } from '../shared/query/ast'
import { basinConfig, basinQuery, BasinError, ERROR_STATUS, recordQuery, type BasinResult, type QueryKind } from './lib/basin'
import { compileFacet, compileHistogram, compileQuery, compileServices, compileTrace, compileTraceErrors, CompileError, TRACE_ERRORS_MAX, TRACE_ID_RE, TRACE_ROOT_MAX_MS, type Ctx } from './lib/query/compile'
import { getProject } from './lib/projects'
import { cachedFacet, storeFacet } from './lib/facets'
import { createSaved, deleteSaved, getSaved, listSaved, updateSaved } from './lib/saved-queries'
import { cleanColumns } from '../shared/columns'
import { askRoute } from './ask'

type Vars = AppEnv & { Variables: AppEnv['Variables'] & { projectId: string } }

/** Facets and services look back at most this far. */
const MAX_LOOKBACK_MS = 7 * 86400_000

const ctxOf = (c: Context<Vars>): Ctx => ({ projectId: c.get('projectId'), now: Date.now(), namespace: c.env.BASIN_NAMESPACE || 'houston' })

/** Runs compiled SQL, records its cost after the response, maps errors to HTTP. */
async function run(c: Context<Vars>, kind: QueryKind, sql: string, json: string[] = []): Promise<BasinResult> {
  const projectId = c.get('projectId')
  try {
    const r = await basinQuery(basinConfig(c.env), sql, { json })
    c.executionCtx.waitUntil(recordQuery(c.env.DB, { projectId, kind, ms: r.ms, bytesScanned: r.bytesScanned, filesScanned: r.filesScanned, rows: r.rows.length, error: null }).catch((e) => console.error('query_stats', e)))
    return r
  } catch (e) {
    if (e instanceof BasinError && e.kind !== 'not_configured')
      c.executionCtx.waitUntil(recordQuery(c.env.DB, { projectId, kind, ms: e.ms, bytesScanned: 0, filesScanned: 0, rows: 0, error: e.kind }).catch((err) => console.error('query_stats', err)))
    throw e
  }
}

const meta = (r: BasinResult, from: number, to: number) => ({ ms: r.ms, bytesScanned: r.bytesScanned, from, to })

const parseQuery = async (c: Context<Vars>): Promise<{ ok: true; q: Query } | { ok: false; res: Response }> => {
  const body = await c.req.json().catch(() => undefined)
  const p = querySchema.safeParse(body)
  if (!p.success) return { ok: false, res: c.json({ error: 'invalid_query', issues: p.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, 400) }
  return { ok: true, q: p.data }
}

const windowParam = (v: string | undefined, def: string) => {
  const w = v ?? def
  const ms = durationMs(w)
  return DURATION_RE.test(w) && ms > 0 && ms <= MAX_LOOKBACK_MS ? { w, ms } : null
}

export const query = new Hono<Vars>()

// every route here: an existing project (listed, so unknown /api paths still 404)
const PATHS = ['/query', '/query/*', '/traces/*', '/facets/*', '/services', '/saved-queries', '/saved-queries/*']
for (const path of PATHS)
  query.use(path, async (c, next) => {
    const ref = c.req.query('project')
    const p = ref ? await getProject(c.env.DB, ref) : null
    if (!p) return c.json({ error: ref ? 'project_not_found' : 'project_required' }, ref ? 404 : 400)
    c.set('projectId', p.id)
    await next()
  })

query.onError((e, c) => {
  if (e instanceof BasinError) return c.json({ error: e.kind, message: e.message }, ERROR_STATUS[e.kind])
  if (e instanceof CompileError) return c.json({ error: 'invalid_query', message: e.message }, 400)
  console.error('query', e)
  return c.json({ error: 'internal' }, 500)
})

// { question, signal?, timeRange?, current?, timeZone? } → { query, explanation? }: a proposal, not run here
query.post('/query/ask', (c) => askRoute(c, ctxOf(c)))

// rows, or an aggregate table when the AST has agg
query.post('/query', async (c) => {
  const p = await parseQuery(c)
  if (!p.ok) return p.res
  const { sql, from, to } = compileQuery(p.q, ctxOf(c))
  const r = await run(c, p.q.agg ? 'aggregate' : 'events', sql, p.q.agg ? [] : JSON_COLUMNS[p.q.signal])
  return c.json({ rows: r.rows, meta: meta(r, from, to) })
})

query.post('/query/histogram', async (c) => {
  const p = await parseQuery(c)
  if (!p.ok) return p.res
  const { sql, from, to, bucketSeconds, topN } = compileHistogram(p.q, ctxOf(c))
  const r = await run(c, 'histogram', sql)
  return c.json({ buckets: r.rows, bucketSeconds, topN, meta: meta(r, from, to) })
})

// { traceIds, from, to }: which of these traces (a page of the Traces list) have an ERROR span; from/to is the span
// their roots cover (earliest root ts to latest root end), the lookup adds 5 min
query.post('/traces/errors', async (c) => {
  const body = await c.req.json<{ traceIds?: unknown; from?: unknown; to?: unknown }>().catch(() => ({}) as { traceIds?: unknown; from?: unknown; to?: unknown })
  const { traceIds, from, to } = body
  const ids = Array.isArray(traceIds) ? traceIds : null
  if (!ids || !ids.length || ids.length > TRACE_ERRORS_MAX || !ids.every((id) => typeof id === 'string' && TRACE_ID_RE.test(id))) return c.json({ error: 'invalid_trace_ids' }, 400)
  if (!Number.isInteger(from) || !Number.isInteger(to) || (to as number) <= (from as number) || (to as number) - (from as number) > MAX_WINDOW_MS) return c.json({ error: 'invalid_window' }, 400)
  const q = compileTraceErrors(ids as string[], { from: from as number, to: to as number }, ctxOf(c))
  const r = await run(c, 'trace_errors', q.sql)
  return c.json({ traceIds: r.rows.map((x) => String(x.trace_id)), meta: meta(r, q.from, q.to) })
})

// ?ts= a time hint (epoch ms or RFC3339): a span's or log's ts. Searches ± 1 h around it; now when absent.
// &dur= (ms, with ts) the root span's duration, ts being the root's: searches [ts − 2 min, ts + dur + 5 min) instead.
query.get('/traces/:traceId', async (c) => {
  const id = c.req.param('traceId').toLowerCase()
  if (!TRACE_ID_RE.test(id)) return c.json({ error: 'invalid_trace_id' }, 400)
  const hint = c.req.query('ts')
  const around = hint === undefined ? Date.now() : /^\d+$/.test(hint) ? Number(hint) : Date.parse(hint)
  if (!Number.isFinite(around)) return c.json({ error: 'invalid_ts' }, 400)
  const d = c.req.query('dur')
  const dur = d === undefined ? undefined : /^\d+(\.\d+)?$/.test(d) ? Number(d) : NaN
  if (dur !== undefined && (hint === undefined || !(dur <= TRACE_ROOT_MAX_MS))) return c.json({ error: 'invalid_duration' }, 400)
  const { sql, from, to } = compileTrace(id, around, ctxOf(c), dur)
  const r = await run(c, 'trace', sql, JSON_COLUMNS.spans)
  if (!r.rows.length) return c.json({ error: 'not_found', meta: meta(r, from, to) }, 404)
  return c.json({ traceId: id, spans: r.rows, meta: meta(r, from, to) })
})

// ?signal=logs|spans|metrics (default logs) &window=1h (≤ 7d). Cached in D1 for 5 minutes per project, signal, field, window.
query.get('/facets/:field', async (c) => {
  const signal = (c.req.query('signal') ?? 'logs') as Signal
  if (!SIGNALS.includes(signal)) return c.json({ error: 'invalid_signal' }, 400)
  if (!parseField(signal, c.req.param('field'))) return c.json({ error: 'unknown_field' }, 400)
  const field = canonicalField(signal, c.req.param('field')) // attr.http.route and http_route share a cache entry
  const win = windowParam(c.req.query('window'), '1h')
  if (!win) return c.json({ error: 'invalid_window' }, 400)
  const ctx = ctxOf(c)
  const hit = await cachedFacet(c.env.DB, ctx.projectId, signal, field, win.w, ctx.now)
  if (hit) return c.json({ field, signal, window: win.w, values: hit.values, computedAt: hit.computedAt, cached: true })
  const { sql } = compileFacet({ signal, timeRange: { last: win.w }, filters: [] }, field, ctx)
  const r = await run(c, 'facet', sql)
  const values = r.rows.map((x) => ({ value: x.value, count: Number(x.count) }))
  c.executionCtx.waitUntil(storeFacet(c.env.DB, ctx.projectId, signal, field, win.w, values, ctx.now).catch((e) => console.error('facet_cache', e)))
  return c.json({ field, signal, window: win.w, values, computedAt: ctx.now, cached: false })
})

// ?window=1h (≤ 7d): every service seen in spans or logs, with span RED numbers and log counts
query.get('/services', async (c) => {
  const win = windowParam(c.req.query('window'), '1h')
  if (!win) return c.json({ error: 'invalid_window' }, 400)
  const ctx = ctxOf(c)
  const range = { from: ctx.now - win.ms, to: ctx.now }
  const q = compileServices(range, ctx)
  const [spans, logs] = await Promise.all([run(c, 'services', q.spans), run(c, 'services', q.logs)])
  const by = new Map<string, { service: string; spans: number; spanErrors: number; p50Ns: number | null; p95Ns: number | null; logs: number; logErrors: number }>()
  const get = (s: string) => by.get(s) ?? by.set(s, { service: s, spans: 0, spanErrors: 0, p50Ns: null, p95Ns: null, logs: 0, logErrors: 0 }).get(s)!
  for (const r of spans.rows) Object.assign(get(String(r.service)), { spans: Number(r.spans), spanErrors: Number(r.errors), p50Ns: r.p50_ns == null ? null : Number(r.p50_ns), p95Ns: r.p95_ns == null ? null : Number(r.p95_ns) })
  for (const r of logs.rows) Object.assign(get(String(r.service)), { logs: Number(r.logs), logErrors: Number(r.errors) })
  const services = [...by.values()].sort((a, b) => b.spans + b.logs - (a.spans + a.logs))
  return c.json({ window: win.w, services, meta: { ms: Math.max(spans.ms, logs.ms), bytesScanned: spans.bytesScanned + logs.bytesScanned, ...range } })
})

// --- saved queries: per project, shared by the team ---
const cleanName = (v: unknown) => (typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 120 ? v.trim() : null)

query.get('/saved-queries', async (c) => c.json({ queries: await listSaved(c.env.DB, c.get('projectId')) }))

/** `columns` in a body: absent (undefined), null (none), or a column list for the signal; false when it's invalid. */
const savedColumns = (v: unknown, signal: Signal): string[] | null | undefined | false => {
  if (v === undefined || v === null) return v
  if (signal !== 'logs' && signal !== 'spans') return false
  return (Array.isArray(v) && v.length <= 40 && cleanColumns(signal, v)) || false
}

type SavedBody = { name?: unknown; query?: unknown; columns?: unknown }

query.post('/saved-queries', async (c) => {
  const body = await c.req.json<SavedBody>().catch(() => ({}) as SavedBody)
  const name = cleanName(body.name)
  if (!name) return c.json({ error: 'invalid_name' }, 400)
  const q = querySchema.safeParse(body.query)
  if (!q.success) return c.json({ error: 'invalid_query', issues: q.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, 400)
  const columns = savedColumns(body.columns, q.data.signal)
  if (columns === false) return c.json({ error: 'invalid_columns' }, 400)
  return c.json({ query: await createSaved(c.env.DB, c.get('projectId'), name, q.data, c.get('user').id, Date.now(), columns ?? null) }, 201)
})

query.patch('/saved-queries/:id', async (c) => {
  const body = await c.req.json<SavedBody>().catch(() => ({}) as SavedBody)
  const name = body.name === undefined ? undefined : cleanName(body.name)
  if (name === null) return c.json({ error: 'invalid_name' }, 400)
  let q: Query | undefined
  if (body.query !== undefined) {
    const p = querySchema.safeParse(body.query)
    if (!p.success) return c.json({ error: 'invalid_query', issues: p.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, 400)
    q = p.data
  }
  let columns: string[] | null | undefined
  if (body.columns !== undefined) {
    // checked against the signal the query will have
    const signal = q?.signal ?? (await getSaved(c.env.DB, c.get('projectId'), c.req.param('id')))?.query.signal
    if (!signal) return c.json({ error: 'not_found' }, 404)
    const cols = savedColumns(body.columns, signal)
    if (cols === false) return c.json({ error: 'invalid_columns' }, 400)
    columns = cols
  }
  const saved = await updateSaved(c.env.DB, c.get('projectId'), c.req.param('id'), { name, query: q, columns })
  return saved ? c.json({ query: saved }) : c.json({ error: 'not_found' }, 404)
})

query.delete('/saved-queries/:id', async (c) =>
  (await deleteSaved(c.env.DB, c.get('projectId'), c.req.param('id'))) ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404),
)
