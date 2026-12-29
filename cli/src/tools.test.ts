// A command and its MCP tool, given the same arguments, ask the API the same thing and keep the same of its answer.
// The command runs through the real command tree against a stubbed fetch, the tool through its API client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiAs } from '../../worker/lib/mcp/api'
import { TOOLS } from '../../worker/lib/mcp/tools'
import { buildProgram } from './program.ts'

type Asked = { method: string; path: string; query: Record<string, string>; project: string | null; noCache: string | null; body: unknown }
type Answers = (a: Asked) => unknown

const URL_ = 'https://houston.example.com'
const TRACE = 'a'.repeat(32)
const HASH = 'b'.repeat(32)
const MONITOR = '11111111-2222-3333-4444-555555555555'

let asked: Asked[]
let answers: Answers
let out: string

async function record(req: Request): Promise<Response> {
  const u = new URL(req.url)
  const text = await req.text()
  const a = { method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), project: req.headers.get('x-houston-project'), noCache: req.headers.get('x-cache-control'), body: text ? JSON.parse(text) : undefined }
  asked.push(a)
  return Response.json(answers(a))
}

beforeEach(() => {
  asked = []
  out = ''
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2030, 0, 1) })
  for (const [k, v] of Object.entries({ HOUSTON_CONFIG: '/nonexistent/houston.json', HOUSTON_URL: URL_, HOUSTON_TOKEN: 'hsc_test', HOUSTON_PROJECT: '', HOUSTON_PROFILE: '', TZ: 'UTC' })) vi.stubEnv(k, v)
  vi.stubGlobal('fetch', (u: URL, init: RequestInit) => record(new Request(u, init)))
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += s), true))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  process.exitCode = undefined
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function byCommand(argv: string[]) {
  asked = []
  out = ''
  await buildProgram().parseAsync(['--json', ...argv], { from: 'user' })
  expect(process.exitCode, argv.join(' ')).toBeUndefined()
  return { asked, answer: JSON.parse(out) as unknown }
}

async function byTool(name: string, args: Record<string, unknown>) {
  asked = []
  const t = TOOLS.find((x) => x.name === name)!
  const api = apiAs(record, {} as never, {} as never, URL_, { id: 'u1', email: 'a@example.com', isAdmin: true })
  const answer = await t.run(api, t.input.parse(args) as never)
  return { asked, answer: JSON.parse(JSON.stringify(answer)) as unknown }
}

const meta = { ms: 1, bytesScanned: 2, from: 0, to: 1 }
const rows = { rows: [{ ts: '2030-01-01T00:00:00Z', service: 'api', body: 'x', attributes: { 'user.id': 7 } }], meta }
const candidate = (id: string, kind: string) => ({ id, kind, project: { slug: 'shop', name: 'Shop' }, summary: 's' })
const statement = (id: string, calls: number) => ({ id, calls, totalNs: calls, p50Ns: 1, p95Ns: 1, maxNs: 1, errors: 0, rows: null, perTrace: { traces: 1, p95: 1, max: 1 }, summary: id, project: { slug: 'shop', name: 'Shop' }, traces: { slowest: null, slow: null, failed: null, repeated: null }, callers: [], moreCallers: 0, services: [], idKind: 'hash' })
const dbStats = { totals: { calls: 3 }, projects: [], queries: [statement(HASH, 1), statement('c'.repeat(32), 9)], candidates: [candidate(HASH, 'slow'), candidate(HASH, 'busy')], series: {}, meta }
const usage = { totals: { calls: 0 }, projects: [], models: [], paths: [{ path: '/a', cost: 1, calls: 1, project: { slug: 'shop' }, unpriced: {}, tokens: {} }, { path: '/b', cost: 2, calls: 5, project: { slug: 'shop' }, unpriced: {}, tokens: {} }], services: [], rows: [], series: {}, prices: { sources: [] }, meta }
const priceList = { prices: [{ provider: 'p', model: 'big', input: 9 }, { provider: 'p', model: 'small', input: 1 }, { provider: 'q', model: 'big', input: 3 }], sync: { sources: [], nextAt: null } }
const spec = { name: 'm', signal: 'spans', filters: [], agg: { fn: 'count' }, op: 'gt', threshold: 1, windowMs: 300_000, intervalMs: 300_000, enabled: true, channelIds: [] }
const tested = { window: { from: 0, to: 1 }, state: 'ok', value: 1, groups: [], transitions: [], notices: 0, truncated: false, meta }
const issues = { issues: [], truncated: false, filters: { status: 'open', service: null, env: null }, capacity: { full: false }, recording: true }
const query = { measures: ['Logs.count'], dimensions: ['Logs.service'] }
const savedRows = { id: 's1', name: 'Slow', query: { signal: 'spans', timeRange: { last: '1h' }, filters: [], limit: 500 } }
const shop = ['--project', 'shop']
/** What a saved monitor has that an edit must keep, and what it must not send back. */
const kept = { id: MONITOR, groupBy: 'service', recovery: 0.5, renotifyMs: 3_600_000, channelIds: ['c1'], filters: [{ field: 'env', op: 'eq', value: 'production' }], search: 'boom', mutedUntil: 5, status: { state: 'ok' } }
const alerts = { alerts: { channelIds: ['c1'], includeLogs: true, env: 'production' } }

type Case = [argv: string[], tool: string, args: Record<string, unknown>, answers: unknown]
const cases: Case[] = [
  [['logs', 'severity=ERROR', 'service=api', '--since', '1h', '--limit', '5', '--fields', 'ts,attr.user.id', ...shop], 'logs', { project: 'shop', filters: ['severity=ERROR', 'service=api'], since: '1h', limit: 5, fields: ['ts', 'attr.user.id'] }, rows],
  [['spans', '--roots', '--search', 'GET', '--from', '2h', '--to', '1h', '--limit', '7', ...shop], 'spans', { project: 'shop', roots: true, search: 'GET', from: '2h', to: '1h', limit: '7' }, rows],
  [['events', ...shop], 'events', { project: 'shop' }, { events: [], meta }],
  [['events', 'deployment.finished', 'service=api', '--limit', '3', ...shop], 'events', { project: 'shop', name: 'deployment.finished', filters: ['service=api'], limit: 3 }, rows],
  [['count', '--by', 'service', ...shop], 'count', { project: 'shop', by: 'service' }, { rows: [], meta }],
  [['agg', 'p95:duration_ns', 'kind=SERVER', '--signal', 'spans', '--by', 'http_route', ...shop], 'agg', { project: 'shop', fn: 'p95:duration_ns', filters: ['kind=SERVER'], signal: 'spans', by: 'http_route' }, { rows: [], meta }],
  [['histogram', '--by', 'service', '--since', '6h', ...shop], 'histogram', { project: 'shop', by: 'service', since: '6h' }, { buckets: [], bucketSeconds: 60, topN: null, meta }],
  [['histogram', '--total', ...shop], 'histogram', { project: 'shop', total: true }, { buckets: [], bucketSeconds: 60, topN: null, meta }],
  [['facets', 'attr.user.id', ...shop], 'facets', { project: 'shop', field: 'attr.user.id' }, { values: [] }],
  [['services', ...shop], 'services', { project: 'shop' }, { services: [], meta }],
  [['trace', TRACE, '--ts', '2030-01-01T00:00:00Z', '--dur', '12.5', ...shop], 'trace', { project: 'shop', trace_id: TRACE, ts: '2030-01-01T00:00:00Z', dur: 12.5 }, { traceId: TRACE, spans: [], meta }],
  [['trace-errors', TRACE.toUpperCase(), ...shop], 'trace_errors', { project: 'shop', trace_ids: [TRACE.toUpperCase()] }, { traceIds: [], meta }],
  [['saved', 'list', ...shop], 'saved_list', { project: 'shop' }, { queries: [] }],
  [['ask', 'slow requests', '--since', '1h', '--run', '--limit', '4', ...shop], 'ask', { project: 'shop', question: 'slow requests', since: '1h', run: true, limit: 4 }, (a: Asked) => (a.path.endsWith('/ask') ? { query: savedRows.query, meta: {} } : rows)],
  [['db', 'candidates', '--kind', 'busy', ...shop], 'db_candidates', { project: 'shop', kind: 'busy' }, dbStats],
  [['db', 'queries', '--all-projects', '--sort', 'calls', '--limit', '1'], 'db_queries', { all_projects: true, sort: 'calls', limit: 1 }, dbStats],
  [['db', 'query', HASH, '--since', '2h', ...shop], 'db_query', { project: 'shop', id: HASH, since: '2h' }, (a: Asked) => (a.path === '/api/db/queries' ? dbStats : { hash: HASH, text: 'SELECT ?' })],
  [['llm', '--by', 'path', '--sort', 'calls', '--limit', '1', ...shop], 'llm', { project: 'shop', by: 'path', sort: 'calls', limit: 1 }, usage],
  [['prices', 'big', '--sort', 'input', '--limit', '1'], 'prices', { words: ['big'], sort: 'input', limit: 1 }, priceList],
  [['overview'], 'overview', {}, { projects: [] }],
  [['projects', 'list', '--all'], 'projects_list', { all: true }, { projects: [] }],
  [['channels', 'list'], 'channels_list', {}, { channels: [] }],
  [['keys', 'list', ...shop], 'keys_list', { project: 'shop' }, { project: {}, keys: [] }],
  [['issues', 'list', '--all-projects', '--env', '*', '--service', 'api'], 'issues_list', { all_projects: true, env: '*', service: 'api' }, issues],
  [['issues', 'alerts', ...shop], 'issues_alerts', { project: 'shop' }, { alerts: { channelIds: [], includeLogs: false, env: null } }],
  [['monitors', 'list', '--all-projects'], 'monitors_list', { all_projects: true }, { monitors: [] }],
  [['monitors', 'events', MONITOR, ...shop], 'monitors_events', { project: 'shop', id: MONITOR }, { events: [] }],
  [['monitors', 'test', 'service=api', '--signal', 'spans', '--agg', 'error_ratio', '--threshold', '0.02', '--window', '10m', ...shop], 'monitors_test', { project: 'shop', filters: ['service=api'], signal: 'spans', agg: 'error_ratio', threshold: 0.02, window: '10m' }, tested],
  [['monitors', 'series', '--agg', 'p95:duration_ns', '--signal', 'spans', '--hours', '6', ...shop], 'monitors_series', { project: 'shop', agg: 'p95:duration_ns', signal: 'spans', hours: 6 }, { buckets: [], meta }],
  [['cube', 'query', JSON.stringify(query), '--no-cache', ...shop], 'cube_query', { project: 'shop', query, no_cache: true }, { results: [{ data: [] }] }],
  [['cube', 'sql', JSON.stringify(query)], 'cube_sql', { query: JSON.stringify(query) }, { sql: 'SELECT 1', params: [] }],
  [['cube', 'sql', '--analysis', JSON.stringify(query)], 'cube_sql', { query, analysis: true }, { valid: true }],
  [['cube', 'explain', JSON.stringify(query)], 'cube_explain', { query }, { raw: 'plan' }],
  [['dashboards', 'list', '--mine', ...shop], 'dashboards_list', { project: 'shop', mine: true }, { mine: [], others: [] }],
  [['notebooks', 'list', '--cross'], 'notebooks_list', { cross: true }, { mine: [], others: [] }],

  [['saved', 'save', '5xx', 'spans', 'http_status>=500', '--since', '1h', ...shop], 'saved_save', { project: 'shop', name: '5xx', signal: 'spans', filters: ['http_status>=500'], since: '1h' }, { query: savedRows }],
  [['saved', 'update', 's1', '--name', 'Slower', ...shop], 'saved_update', { project: 'shop', id: 's1', name: 'Slower' }, { query: savedRows }],
  [
    ['saved', 'update', 's1', 'kind=SERVER', '--signal', 'spans', '--agg', 'p95:duration_ns', '--by', 'service', '--limit', '5', ...shop],
    'saved_update',
    { project: 'shop', id: 's1', signal: 'spans', filters: ['kind=SERVER'], agg: 'p95:duration_ns', by: ['service'], limit: 5 },
    { query: savedRows },
  ],
  [['saved', 'delete', 's1', ...shop], 'saved_delete', { project: 'shop', id: 's1' }, { ok: true }],
  [['dashboards', 'create', '--name', 'New', '--config', '{"portlets":[]}'], 'dashboards_create', { name: 'New', config: { portlets: [] } }, { dashboard: {} }],
  [['dashboards', 'create', '--name', 'New', ...shop], 'dashboards_create', { name: 'New', project: 'shop' }, { dashboard: {} }],
  [['dashboards', 'update', 'd1', '--description', 'x', '--config', '{"portlets":[]}', '--cross'], 'dashboards_update', { id: 'd1', description: 'x', config: '{"portlets":[]}', cross: true }, { dashboard: {} }],
  [['dashboards', 'reset', 'overview'], 'dashboards_reset', { id: 'overview' }, { dashboard: {} }],
  [['notebooks', 'update', 'n1', '--name', 'x', ...shop], 'notebooks_update', { id: 'n1', name: 'x', project: 'shop' }, { notebook: {} }],
  [['notebooks', 'delete', 'n1'], 'notebooks_delete', { id: 'n1' }, { ok: true }],
  [
    ['monitors', 'create', 'service=api', '--name', 'New', '--threshold', '3', '--op', '<', '--recovery', '4', '--renotify', '1h', '--channel', 'c1', 'c2', '--disabled', ...shop],
    'monitors_create',
    { project: 'shop', filters: ['service=api'], name: 'New', threshold: 3, op: '<', recovery: 4, renotify: '1h', channel: ['c1', 'c2'], disabled: true },
    { monitor: { ...spec, id: MONITOR } },
  ],
  [['monitors', 'edit', MONITOR, '--threshold', '7', '--search', '', ...shop], 'monitors_edit', { project: 'shop', id: MONITOR, threshold: 7, search: '' }, { monitor: { ...spec, ...kept } }],
  [['monitors', 'edit', MONITOR, 'service=web', '--channel', 'c2', '--window', '1h', ...shop], 'monitors_edit', { project: 'shop', id: MONITOR, filters: ['service=web'], channel: ['c2'], window: '1h' }, { monitor: { ...spec, ...kept } }],
  [['monitors', 'delete', MONITOR, ...shop], 'monitors_delete', { project: 'shop', id: MONITOR }, { ok: true }],
  [['monitors', 'mute', MONITOR, '--for', '2h', ...shop], 'monitors_mute', { project: 'shop', id: MONITOR, for: '2h' }, { monitor: { ...spec, mutedUntil: 1 } }],
  [['monitors', 'mute', MONITOR, ...shop], 'monitors_mute', { project: 'shop', id: MONITOR }, { monitor: { ...spec, mutedUntil: 1 } }],
  [['monitors', 'unmute', MONITOR, ...shop], 'monitors_unmute', { project: 'shop', id: MONITOR }, { monitor: { ...spec, mutedUntil: null } }],
  [['issues', 'resolve', TRACE, ...shop], 'issues_resolve', { project: 'shop', id: TRACE }, { issue: { title: 'x' } }],
  [['issues', 'reopen', TRACE, ...shop], 'issues_reopen', { project: 'shop', id: TRACE }, { issue: { title: 'x' } }],
  [['issues', 'ignore', TRACE, ...shop], 'issues_ignore', { project: 'shop', id: TRACE }, { issue: { title: 'x' } }],
  [['issues', 'alerts', '--no-channel', ...shop], 'issues_alerts_set', { project: 'shop', channel: [] }, alerts],
  [['issues', 'alerts', '--channel', 'c2', '--no-logs', ...shop], 'issues_alerts_set', { project: 'shop', channel: ['c2'], logs: false }, alerts],
  [['issues', 'alerts', '--all-envs', ...shop], 'issues_alerts_set', { project: 'shop', all_envs: true }, alerts],
]

describe('a command and its tool', () => {
  it.each(cases)('%j', async (argv, name, args, a) => {
    answers = typeof a === 'function' ? (a as Answers) : () => a
    const command = await byCommand(argv)
    const tool = await byTool(name, args)
    expect(command.asked.length).toBeGreaterThan(0)
    expect(tool.asked).toEqual(command.asked)
    expect(tool.answer).toEqual(command.answer)
  })

  it('tests a saved monitor with the same call', async () => {
    answers = (a) => (a.method === 'GET' ? { monitor: spec, groups: [] } : tested)
    const command = await byCommand(['monitors', 'test', MONITOR, ...shop])
    const tool = await byTool('monitors_test', { project: 'shop', id: MONITOR })
    // the command also reads the monitor, to word its table
    expect(tool.asked).toEqual(command.asked.slice(1))
    expect(tool.answer).toEqual(command.answer)
  })
})

describe('row searches', () => {
  it('give 20 rows by default, not the command’s 100, and as many as are asked for', async () => {
    answers = (a) => (a.path === '/api/saved-queries' ? { queries: [savedRows, { ...savedRows, id: 's2', query: { ...savedRows.query, limit: 5 } }, { ...savedRows, id: 's3', query: { ...savedRows.query, agg: { fn: 'count' } } }] } : rows)
    const limit = async (name: string, args: Record<string, unknown>) => ((await byTool(name, { project: 'shop', ...args })).asked.at(-1)!.body as { limit: number }).limit
    for (const [name, args] of [['logs', {}], ['spans', {}], ['events', { name: 'x' }], ['saved_run', { id_or_name: 'slow' }]] as const) {
      expect(await limit(name, args), name).toBe(20)
      expect(await limit(name, { ...args, limit: 300 }), name).toBe(300)
    }
    // a saved query's own smaller limit, and an aggregate's, stay
    expect(await limit('saved_run', { id_or_name: 's2' })).toBe(5)
    expect(await limit('saved_run', { id_or_name: 's3' })).toBe(500)
    await byCommand(['logs', ...shop])
    expect(asked[0].body).toMatchObject({ limit: 100 })
  })
})
