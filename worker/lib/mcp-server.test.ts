// The MCP server end to end: /mcp through the Worker's own fetch, its tools on the real API and migrations, Basin faked
// at fetch and Workers AI at the binding.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createToken } from './cli-tokens'
import { randomToken, sha256Hex } from './auth-utils'
import { annotationsOf, RESULT_MAX } from './mcp/server'
import { ACCESS_TTL, GRANT_IDLE, setMcpEnabled } from './mcp/store'
import { tool } from './mcp/tool'
import { TOOLS } from './mcp/tools'
import { MAX_BODY } from '../mcp'
import { SECURITY_HEADERS } from './security-headers'
import { addUser, fakeBasin, testEnv, visitor, type TestEnv } from './test-app'

const SITE = 'http://localhost:5299'
const RESOURCE = `${SITE}/mcp`
const NOW = Date.UTC(2030, 0, 1)
const TRACE = 'a'.repeat(32)
const HASH = 'b'.repeat(32)
const ISSUE = 'c'.repeat(32)
const MONITOR = '11111111-2222-3333-4444-555555555555'

let t: TestEnv
let visit: ReturnType<typeof visitor>
let basin: ReturnType<typeof fakeBasin>
let cli: string

const rowOf = (sql: string): Record<string, unknown>[] => (/^EXPLAIN/i.test(sql) ? [{ plan: 'scan' }] : [{ trace_id: TRACE, span_id: 's1', ts: '2030-01-01T00:00:00Z', service: 'api', body: 'hello', value: 3, count: 3 }])

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  t = testEnv()
  visit = visitor(t)
  basin = fakeBasin(rowOf)
  vi.stubGlobal('fetch', basin.fetch)
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'Shop', 'shop', 0)").run()
  addUser(t, 'u1', 'a@example.com')
  addUser(t, 'root', 'root@example.com', true)
  cli = (await createToken(t.env.DB, 'u1', 'laptop', NOW)).token
})
afterEach(async () => {
  await Promise.all(t.pending.splice(0))
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A connection's access token, as the sign-in leaves it. */
async function connect(scopes = 'mcp:read mcp:write', userId = 'u1', id = 'g1') {
  const raw = `hsm_${randomToken()}`
  t.sqlite
    .prepare("INSERT INTO mcp_grants (id, user_id, client_id, client_name, scopes, resource, created_at, last_used_at, expires_at) VALUES (?, ?, 'https://app.example.com/c.json', 'An app', ?, ?, ?, ?, ?)")
    .run(id, userId, scopes, RESOURCE, NOW, NOW, NOW + 3 * GRANT_IDLE)
  t.sqlite.prepare("INSERT INTO mcp_tokens (token_hash, grant_id, kind, created_at, expires_at) VALUES (?, ?, 'access', ?, ?)").run(await sha256Hex(raw), id, NOW, NOW + ACCESS_TTL)
  return raw
}
const adminToken = async () => (await createToken(t.env.DB, 'root', 'laptop', NOW)).token

const post = (token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  visit('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token !== null && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
const message = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id: 1, method, params })
const INIT = message('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })

type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string } }
/** The answer's message, from JSON or a one-message event stream. */
async function rpc(res: Response): Promise<Rpc> {
  const text = await res.text()
  const data = text.split('\n').find((l) => l.startsWith('data: '))
  return JSON.parse(data ? data.slice(6) : text) as Rpc
}
type Called = { content: { text: string }[]; isError?: boolean }
async function call(token: string, name: string, args: unknown = {}) {
  const res = await post(token, message('tools/call', { name, arguments: args }))
  expect(res.status, name).toBe(200)
  const r = (await rpc(res)).result as unknown as Called
  const text = r.content[0].text
  return { error: !!r.isError, text, json: () => JSON.parse(r.isError ? text : text.slice(text.indexOf('\n') + 1)) as Record<string, never> }
}
type Listed = { name: string; title: string; description: string; inputSchema: { additionalProperties?: boolean }; annotations: Record<string, boolean> }
const list = async (token: string) => (await rpc(await post(token, message('tools/list')))).result!.tools as Listed[]

describe('the protocol', () => {
  it.each(['a connection', 'a CLI token'])('initializes, lists and calls with %s', async (kind) => {
    const token = kind === 'a CLI token' ? cli : await connect()
    const res = await post(token, INIT)
    expect(res.status).toBe(200)
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(k)).toBe(v)
    const init = (await rpc(res)).result!
    expect(init).toMatchObject({ capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'houston', title: 'houston', websiteUrl: SITE } })
    expect(init.instructions).toBeTruthy()
    expect((await post(token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    expect((await list(token)).map((x) => x.name)).toContain('issues_list')
    const { projects } = (await call(token, 'projects_list')).json()
    expect(projects).toEqual([{ id: 'p1', name: 'Shop', slug: 'shop' }])
  })

  it('serves the 2026 protocol too', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} }
    const ask = async (method: string, params = {}, more = {}) => rpc(await post(cli, message(method, { ...params, _meta: meta }), { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...more }))
    const discovered = (await ask('server/discover')).result!
    expect(JSON.stringify(discovered)).toContain(`${SITE}/apple-touch-icon.png`)
    const r = await ask('tools/call', { name: 'overview', arguments: {} }, { 'mcp-name': 'overview' })
    expect(r.result?.isError).toBeFalsy()
    expect(r.result?.content).toBeTruthy()
  })

  it('advertises icons that exist in public/, of the type and size stated', async () => {
    const fs = (await import('node:' + 'fs')) as { readFileSync(p: string): Uint8Array }
    const { icons } = (await rpc(await post(cli, INIT))).result!.serverInfo as { icons: { src: string; mimeType: string; sizes: string[]; theme?: string }[] }
    expect(icons[0].mimeType).toBe('image/png')
    for (const icon of icons) {
      const u = new URL(icon.src)
      expect(u.origin).toBe(SITE)
      const file = fs.readFileSync(new URL(`../../public${u.pathname}`, (import.meta as unknown as { url: string }).url).pathname)
      const view = new DataView(file.buffer, file.byteOffset)
      if (icon.mimeType === 'image/png') {
        expect([...file.slice(1, 4)]).toEqual([0x50, 0x4e, 0x47])
        expect(icon.sizes).toEqual([`${view.getUint32(16)}x${view.getUint32(20)}`])
      } else {
        expect(icon.mimeType).toBe('image/svg+xml')
        expect(new TextDecoder().decode(file)).toMatch(/^<svg /)
        expect(icon.sizes).toEqual(['any'])
        expect(u.pathname).toContain(icon.theme!)
      }
    }
    const ico = fs.readFileSync(new URL('../../public/favicon.ico', (import.meta as unknown as { url: string }).url).pathname)
    expect([...ico.slice(0, 6)]).toEqual([0, 0, 1, 0, 3, 0])
    expect([0, 1, 2].map((i) => ico[6 + 16 * i])).toEqual([16, 32, 48])
  })
})

describe('who may call', () => {
  const refused = async (res: Response, invalid: boolean) => {
    expect(res.status).toBe(401)
    const challenge = res.headers.get('www-authenticate')!
    expect(challenge).toContain(`Bearer resource_metadata="${SITE}/.well-known/oauth-protected-resource/mcp"`)
    expect(challenge.includes('error="invalid_token"')).toBe(invalid)
    expect(res.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate')
    expect(res.headers.get('access-control-allow-credentials')).toBeNull()
  }

  it('challenges a missing or unknown token', async () => {
    await refused(await post(null, INIT), false)
    for (const bad of ['x', `hsm_${'a'.repeat(43)}`, `hsc_${'a'.repeat(43)}`, `hs_${'a'.repeat(43)}`]) await refused(await post(bad, INIT), true)
  })

  it('never takes a cookie', async () => {
    const session = randomToken()
    t.sqlite.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(await sha256Hex(session), 'u1', NOW + 1e9, NOW)
    const cookie = `hs_session=${session}`
    expect(await (await visit('/api/auth/me', { headers: { cookie } })).json()).toMatchObject({ user: { id: 'u1' } })
    await refused(await post(null, INIT, { cookie }), false)
  })

  it('refuses an expired token, a revoked connection or CLI token, and a disabled user', async () => {
    const a = await connect()
    expect((await post(a, INIT)).status).toBe(200)
    t.sqlite.prepare('UPDATE mcp_grants SET revoked_at = 1').run()
    await refused(await post(a, INIT), true)
    t.sqlite.prepare('UPDATE mcp_grants SET revoked_at = NULL').run()
    vi.setSystemTime(NOW + ACCESS_TTL)
    await refused(await post(a, INIT), true)
    vi.setSystemTime(NOW)
    t.sqlite.prepare('UPDATE cli_tokens SET revoked_at = 1').run()
    await refused(await post(cli, INIT), true)
    t.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'u1'").run()
    await refused(await post(a, INIT), true)
  })

  it('marks the connection used', async () => {
    const a = await connect()
    vi.setSystemTime(NOW + 120_000)
    await post(a, INIT)
    await Promise.all(t.pending.splice(0))
    expect(t.sqlite.prepare('SELECT last_used_at FROM mcp_grants').get()).toEqual({ last_used_at: NOW + 120_000 })
  })

  it('turns everyone away while the server is off, and works again when it is on', async () => {
    const a = await connect()
    await setMcpEnabled(t.env.DB, false)
    for (const token of [a, cli, null]) {
      const res = await post(token, INIT)
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ error: 'mcp_disabled' })
    }
    await setMcpEnabled(t.env.DB, true)
    for (const token of [a, cli]) expect((await post(token, INIT)).status).toBe(200)
    await refused(await post(null, INIT), false)
  })
})

describe('what is refused before the protocol', () => {
  it('a foreign Origin, not ours or none', async () => {
    expect((await post(cli, INIT, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post(cli, INIT, { origin: SITE })).status).toBe(200)
  })

  it('any method but POST, and a listen subscription', async () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const res = await visit('/mcp', { method, headers: { authorization: `Bearer ${cli}` } })
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toBe('POST')
    }
    expect((await post(cli, message('subscriptions/listen'), { 'mcp-method': 'subscriptions/listen' })).status).toBe(405)
    const preflight = await visit('/mcp', { method: 'OPTIONS', headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('a batch, a body that isn’t JSON and one that is too large', async () => {
    const batch = await post(cli, [message('tools/list'), message('tools/list')])
    expect(batch.status).toBe(400)
    expect((await rpc(batch)).error?.code).toBe(-32600)
    expect((await post(cli, '{')).status).toBe(400)
    expect((await post(cli, ' '.repeat(MAX_BODY + 1))).status).toBe(413)
  })
})

describe('the in-process sign-in', () => {
  it('can’t be had by a request from outside, whatever it sends', async () => {
    const tries: Record<string, string>[] = [{ via: 'mcp' }, { 'x-mcp-user': 'u1' }, { 'x-houston-user': 'root' }, { authorization: 'mcp u1' }, { authorization: 'Bearer mcp' }, { 'mcp-protocol-version': '2026-07-28', 'mcp-name': 'whoami' }]
    // while a tool's own requests are being answered, too
    const [, ...answers] = await Promise.all([call(cli, 'whoami'), ...tries.map((headers) => visit('/api/projects', { headers }))])
    for (const res of answers) expect(res.status).toBe(401)
    // nor by the same token on the API
    expect((await visit('/api/projects', { headers: { authorization: `Bearer ${await connect()}` } })).status).toBe(401)
  })

  it('acts as the connection’s user, and nothing but its own user', async () => {
    expect((await call(cli, 'whoami')).json()).toEqual({ user: { id: 'u1', email: 'a@example.com', isAdmin: false }, url: SITE })
    expect((await call(await connect('mcp:read', 'root'), 'whoami')).json()).toMatchObject({ user: { id: 'root', isAdmin: true } })
  })
})

describe('the tools a caller has', () => {
  const ADMIN = ['keys_list', 'users_list']

  it('hides admin tools from everyone else, and refuses them', async () => {
    const mine = (await list(cli)).map((x) => x.name)
    for (const name of ADMIN) {
      expect(mine).not.toContain(name)
      expect((await rpc(await post(cli, message('tools/call', { name, arguments: { project: 'shop' } })))).error, name).toBeTruthy()
    }
    const root = await adminToken()
    expect((await list(root)).map((x) => x.name)).toEqual(expect.arrayContaining(ADMIN))
    expect((await call(root, 'users_list')).json().users).toHaveLength(2)
    // an admin's flag on a tool everyone has is refused by the API
    const all = await call(cli, 'projects_list', { all: true })
    expect(all.error).toBe(true)
    expect(all.json()).toMatchObject({ error: 'not_found' })
  })

  it('all have a title, a description, a strict schema and a hint', async () => {
    for (const x of await list(await adminToken())) {
      expect(x.title && x.description, x.name).toBeTruthy()
      expect(x.inputSchema.additionalProperties, x.name).toBe(false)
      const t = TOOLS.find((y) => y.name === x.name)!
      expect(x.annotations, x.name).toEqual(annotationsOf(t))
      expect(x.annotations.readOnlyHint, x.name).toBe(!t.writes)
      // a hint that says nothing on a tool that only reads is a mistake in one or the other
      if (!t.writes) expect(t.destructive || t.idempotent, x.name).toBeFalsy()
    }
  })
})

describe('a call', () => {
  it('says which project it needs, and that one is unknown', async () => {
    for (const [name, args] of [['logs', {}], ['issues_list', {}], ['services', {}]] as const) {
      const r = await call(cli, name, args)
      expect(r.error, name).toBe(true)
      expect(r.json()).toMatchObject({ error: 'project_required', hint: expect.stringContaining('projects_list') })
    }
    const r = await call(cli, 'logs', { project: 'nope' })
    expect(r.json()).toMatchObject({ error: 'project_not_found', hint: expect.stringContaining('projects_list') })
    expect(basin.queries).toEqual([])
  })

  it('explains bad arguments in its own terms, without running', async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['logs', { project: 'shop', limt: 3 }, 'limt'],
      ['logs', { project: 'shop', limit: 5000 }, 'limit'],
      ['logs', { project: 'shop', filters: ['nope=1'] }, 'nope'],
      ['logs', { project: 'shop', since: '1h', from: '2h' }, 'since'],
      ['agg', { project: 'shop' }, 'fn'],
      ['llm', { project: 'shop', by: 'project' }, 'all_projects'],
      ['issues_list', { project: 'shop', all_projects: true }, 'all_projects'],
      ['monitors_test', { project: 'shop' }, 'threshold'],
      ['monitors_test', { project: 'shop', id: 'x' }, 'monitor id'],
      ['dashboards_get', { id: '..' }, 'id'],
      ['db_query', { project: 'shop', id: 'x' }, 'x'],
    ]
    for (const [name, args, about] of cases) {
      const r = await call(cli, name, args)
      expect(r.error, name).toBe(true)
      expect(r.json().error, r.text).toBe('invalid_arguments')
      expect(r.text).toContain(about)
      expect(r.text).not.toMatch(/--[a-z]|houston /)
    }
    expect(basin.queries).toEqual([])
  })

  it('passes on what the database says, and hides what it doesn’t expect', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ success: false, errors: [{ code: 1, message: 'bad column' }] }, { status: 400 }))
    expect((await call(cli, 'logs', { project: 'shop' })).json()).toMatchObject({ error: 'bad_query' })
    const broken = tool({ name: 'broken', title: 'b', description: 'b', input: {}, writes: false, run: async () => Promise.reject(new Error('secret detail')) })
    TOOLS.push(broken)
    const r = await call(cli, 'broken')
    TOOLS.splice(TOOLS.indexOf(broken), 1)
    expect(r.json()).toMatchObject({ error: 'internal' })
    expect(r.text).not.toContain('secret')
  })

  it('cuts a long answer and says so', async () => {
    basin = fakeBasin(() => Array.from({ length: 20 }, () => ({ body: 'x'.repeat(10_000) })))
    vi.stubGlobal('fetch', basin.fetch)
    const { text } = await call(cli, 'logs', { project: 'shop' })
    expect(text.length).toBeGreaterThan(RESULT_MAX)
    expect(text.length).toBeLessThan(RESULT_MAX + 500)
    expect(text.slice(-300)).toMatch(/limit/)
    expect((await call(cli, 'logs', { project: 'shop', fields: 'ts' })).text.length).toBeLessThan(2000)
  })

  it('is limited per connection, with an error the model can read', async () => {
    const seen: string[] = []
    t.env.MCP_LIMIT = { limit: async ({ key }: { key: string }) => (seen.push(key), { success: !key.includes('grant:g1') }) } as never
    const r = await call(await connect(), 'whoami')
    expect(r.error).toBe(true)
    expect(r.json()).toMatchObject({ error: 'rate_limited' })
    expect((await call(await connect('mcp:read', 'u1', 'g2'), 'whoami')).error).toBe(false)
    expect((await call(cli, 'whoami')).error).toBe(false)
    expect(seen[0]).toContain('grant:g1')
    expect(seen[2]).toContain('token:')
  })
})

/** One of everything a tool can name. */
function seed() {
  const run = (sql: string, ...v: (string | number)[]) => t.sqlite.prepare(sql).run(...v)
  run("INSERT INTO issues (id, project_id, service, env, kind, title, fingerprint_version, status, first_seen, last_seen, message) VALUES (?, 'p1', 'api', 'production', 'log', 'Boom', 1, 'open', ?, ?, 'boom')", ISSUE, NOW - 1000, NOW - 1000)
  run("INSERT INTO monitors (id, project_id, name, query_json, agg_fn, op, threshold, window_ms, interval_ms, enabled, created_at, updated_at) VALUES (?, 'p1', 'm', '{\"signal\":\"logs\",\"filters\":[]}', 'count', 'gt', 5, 300000, 300000, 1, 0, 0)", MONITOR)
  run("INSERT INTO monitor_state (monitor_id, state, since, next_eval_at) VALUES (?, 'ok', 0, 0)", MONITOR)
  run(`INSERT INTO channels (id, name, kind, config_json, created_at, updated_at) VALUES ('c1', 'Mail', 'email', '{"kind":"email","to":["a@example.com"]}', 0, 0)`)
  run("INSERT INTO monitor_channels (monitor_id, channel_id) VALUES (?, 'c1')", MONITOR)
  run(`INSERT INTO saved_queries (id, project_id, name, query_json, created_at, updated_at) VALUES ('s1', 'p1', 'Errors', '{"signal":"logs","timeRange":{"last":"1h"},"filters":[],"limit":100}', 0, 0)`)
  run("INSERT INTO dashboards (id, name, config_json, created_at, updated_at) VALUES ('d1', 'D', '{\"portlets\":[]}', 0, 0)")
  run("INSERT INTO dashboards (id, name, config_json, builtin, created_at, updated_at) VALUES ('b1', 'Changed', '{\"portlets\":[]}', 'overview', 0, 0)")
  run("INSERT INTO notebooks (id, name, config_json, created_at, updated_at) VALUES ('n1', 'N', '{\"blocks\":[],\"messages\":[]}', 0, 0)")
}

describe('every read tool', () => {
  const at = { project: 'shop' }
  const spec = { ...at, agg: 'count', threshold: 5 }
  const cube = { query: { measures: ['Logs.count'], timeDimensions: [{ dimension: 'Logs.ts', dateRange: 'today' }] } }
  /** name → arguments, and what its answer has */
  const calls: Record<string, [Record<string, unknown>, string]> = {
    overview: [{}, 'projects'],
    projects_list: [{}, 'projects'],
    channels_list: [{ details: true }, 'channels'],
    keys_list: [at, 'keys'],
    users_list: [{}, 'users'],
    issues_list: [at, 'issues'],
    issues_get: [{ ...at, id: ISSUE }, 'issue'],
    issues_alerts: [at, 'alerts'],
    logs: [{ ...at, filters: ['service=api'] }, 'rows'],
    spans: [{ ...at, roots: true }, 'rows'],
    events: [at, 'events'],
    count: [{ ...at, by: ['service'] }, 'rows'],
    agg: [{ ...at, fn: 'p95:duration_ns', signal: 'spans' }, 'rows'],
    histogram: [at, 'buckets'],
    facets: [{ ...at, field: 'service' }, 'values'],
    services: [at, 'services'],
    trace: [{ ...at, trace_id: TRACE, ts: NOW }, 'spans'],
    trace_errors: [{ ...at, trace_ids: [TRACE] }, 'traceIds'],
    saved_list: [at, 'queries'],
    saved_run: [{ ...at, id_or_name: 'errors' }, 'rows'],
    ask: [{ ...at, question: 'errors in the last hour', run: true }, 'result'],
    db_candidates: [at, 'candidates'],
    db_queries: [{ all_projects: true }, 'queries'],
    db_query: [{ ...at, id: HASH }, 'text'],
    llm: [at, 'models'],
    prices: [{}, 'prices'],
    monitors_list: [at, 'monitors'],
    monitors_get: [{ ...at, id: MONITOR }, 'monitor'],
    monitors_events: [{ ...at, id: MONITOR }, 'events'],
    monitors_test: [{ ...at, id: MONITOR }, 'state'],
    monitors_series: [spec, 'buckets'],
    cube_meta: [{}, 'cubes'],
    cube_query: [cube, 'results'],
    cube_sql: [{ ...cube, ...at }, 'sql'],
    cube_explain: [cube, 'raw'],
    dashboards_list: [{}, 'others'],
    dashboards_get: [{ id: 'overview' }, 'dashboard'],
    notebooks_list: [at, 'mine'],
    notebooks_get: [{ id: 'n1' }, 'notebook'],
    whoami: [{}, 'user'],
  }

  beforeEach(() => {
    seed()
    t.data.objects.set(`sql/p1/${HASH}`, 'SELECT ?')
    t.env.AI = { run: async () => ({ response: { query: { signal: 'logs', timeRange: { last: '1h' }, filters: [] }, explanation: 'x' } }) } as never
  })

  it('has a call here', () => {
    expect(Object.keys(calls).sort()).toEqual(TOOLS.filter((x) => !x.writes).map((x) => x.name).sort())
  })

  it.each(Object.entries(calls))('%s', async (name, [args, has]) => {
    const r = await call(await adminToken(), name, args)
    expect(r.error, r.text).toBe(false)
    expect(r.json()).toHaveProperty(has)
  })
})

describe('every write tool', () => {
  const at = { project: 'shop' }
  const issue = { ...at, id: ISSUE }
  const monitor = { ...at, id: MONITOR }
  const saved = { ...at, id: 's1' }
  const portlets = [{ id: 'x', title: 'X', w: 1, h: 1, x: 0, y: 0 }]
  const statusOf = 'SELECT status FROM issues'
  const nameOf = (table: string, id: string) => `SELECT name FROM ${table} WHERE id = '${id}'`
  /** name → arguments, what to read before and after, and what it is then (it was not that before) */
  const calls: Record<string, [args: Record<string, unknown>, sql: string, after: unknown]> = {
    issues_resolve: [issue, statusOf, { status: 'resolved' }],
    issues_reopen: [issue, statusOf, { status: 'open' }],
    issues_ignore: [issue, statusOf, { status: 'ignored' }],
    issues_alerts_set: [{ ...at, channel: ['c1'], logs: true }, 'SELECT c.channel_id, a.include_logs FROM issue_alerts a JOIN issue_channels c USING (project_id)', { channel_id: 'c1', include_logs: 1 }],
    saved_save: [{ ...at, name: 'New', signal: 'spans', filters: ['service=api'] }, "SELECT project_id, created_by FROM saved_queries WHERE name = 'New'", { project_id: 'p1', created_by: 'u1' }],
    saved_update: [{ ...saved, name: 'Renamed' }, nameOf('saved_queries', 's1'), { name: 'Renamed' }],
    saved_delete: [saved, nameOf('saved_queries', 's1'), undefined],
    monitors_create: [{ ...at, name: 'New', threshold: 3, channel: 'c1' }, "SELECT m.threshold, m.created_by, c.channel_id FROM monitors m JOIN monitor_channels c ON c.monitor_id = m.id WHERE m.name = 'New'", { threshold: 3, created_by: 'u1', channel_id: 'c1' }],
    monitors_edit: [{ ...monitor, threshold: 9 }, 'SELECT name, threshold FROM monitors', { name: 'm', threshold: 9 }],
    monitors_delete: [monitor, 'SELECT id FROM monitors', undefined],
    monitors_mute: [{ ...monitor, for: '2h' }, 'SELECT muted_until FROM monitors', { muted_until: NOW + 7_200_000 }],
    monitors_unmute: [monitor, 'SELECT muted_until FROM monitors', { muted_until: null }],
    dashboards_create: [{ ...at, name: 'New', config: { portlets } }, "SELECT project_id, created_by FROM dashboards WHERE name = 'New'", { project_id: 'p1', created_by: 'u1' }],
    dashboards_update: [{ id: 'd1', project: 'shop' }, "SELECT name, project_id FROM dashboards WHERE id = 'd1'", { name: 'D', project_id: 'p1' }],
    dashboards_delete: [{ id: 'd1' }, nameOf('dashboards', 'd1'), undefined],
    dashboards_reset: [{ id: 'overview' }, "SELECT name <> 'Changed' AS reset FROM dashboards WHERE id = 'b1'", { reset: 1 }],
    notebooks_create: [{ name: 'New' }, "SELECT project_id, created_by FROM notebooks WHERE name = 'New'", { project_id: null, created_by: 'u1' }],
    notebooks_update: [{ id: 'n1', description: 'About' }, 'SELECT name, description FROM notebooks', { name: 'N', description: 'About' }],
    notebooks_delete: [{ id: 'n1' }, 'SELECT id FROM notebooks', undefined],
  }
  /** What has to be so first, for the call to change anything. */
  const before: Record<string, string> = {
    issues_reopen: "UPDATE issues SET status = 'ignored'",
    monitors_unmute: 'UPDATE monitors SET muted_until = 9e15',
  }
  const written = TOOLS.filter((x) => x.writes).map((x) => x.name)
  const read = (sql: string) => {
    const row = t.sqlite.prepare(sql).get()
    return row && { ...(row as object) }
  }
  /** Every row there is, but for who is calling (when each was last seen). */
  const everything = () => {
    const tables = (t.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'mcp%' AND name NOT LIKE 'sqlite%' AND name NOT IN ('users', 'cli_tokens')").all() as { name: string }[]).map((x) => x.name)
    return tables.map((name) => [name, t.sqlite.prepare(`SELECT * FROM ${name}`).all()])
  }
  beforeEach(seed)

  it('has a call here', () => {
    expect(Object.keys(calls).sort()).toEqual([...written].sort())
  })

  it.each(Object.entries(calls))('%s changes it, for a connection that may write', async (name, [args, sql, after]) => {
    if (before[name]) t.sqlite.prepare(before[name]).run()
    expect(read(sql)).not.toEqual(after)
    const r = await call(await connect(), name, args)
    expect(r.error, r.text).toBe(false)
    expect(read(sql)).toEqual(after)
  })

  it.each(written)('%s is listed for a read-only connection, but refused with nothing written', async (name) => {
    const reader = await connect('mcp:read')
    expect((await list(reader)).map((x) => x.name)).toContain(name)
    await Promise.all(t.pending.splice(0))
    const was = everything()
    const res = await post(reader, message('tools/call', { name, arguments: calls[name]?.[0] ?? {} }))
    expect(res.status).toBe(403)
    const challenge = res.headers.get('www-authenticate')!
    for (const part of ['error="insufficient_scope"', 'mcp:read mcp:write', `${SITE}/.well-known/oauth-protected-resource/mcp`]) expect(challenge).toContain(part)
    await Promise.all(t.pending.splice(0))
    expect(everything()).toEqual(was)
    expect((await call(reader, 'whoami')).error).toBe(false)
  })

  it('takes a CLI token', async () => {
    expect((await call(cli, 'issues_resolve', issue)).json().issue).toMatchObject({ status: 'resolved' })
    expect(read('SELECT resolved_by FROM issues')).toEqual({ resolved_by: 'u1' })
  })

  it('refuses a change of nothing, and arguments that would be dropped', async () => {
    const was = everything()
    for (const [name, args] of [
      ['issues_alerts_set', at],
      ['issues_alerts_set', { ...at, all_envs: false }],
      ['issues_alerts_set', { ...at, env: 'production', all_envs: true }],
      ['dashboards_update', { id: 'd1' }],
      ['dashboards_update', { id: 'd1', project: 'shop', cross: true }],
      ['dashboards_update', { id: 'd1', config: [] }],
      ['notebooks_update', { id: 'n1', cross: false }],
      ['saved_update', saved],
      ['saved_update', { ...saved, name: 'x', filters: ['service=api'] }],
      ['monitors_create', { ...at, threshold: 1 }],
      ['monitors_mute', { ...monitor, for: 'soon' }],
    ] as const) {
      const r = await call(cli, name, args)
      expect(r.json().error, `${name} ${r.text}`).toBe('invalid_arguments')
      expect(r.text).not.toMatch(/--[a-z]|houston /)
    }
    expect(everything()).toEqual(was)
  })

  it('passes on what the API refuses, with where to look', async () => {
    expect((await call(cli, 'monitors_create', { ...at, name: 'x', threshold: 1, channel: ['nope'] })).json()).toMatchObject({ error: 'unknown_channel', hint: expect.stringContaining('channels_list') })
    expect((await call(cli, 'dashboards_delete', { id: 'b1' })).json()).toMatchObject({ error: 'builtin', hint: expect.stringContaining('dashboards_reset') })
    expect((await call(cli, 'monitors_mute', { ...monitor, for: '90d' })).json()).toMatchObject({ error: 'invalid_mute' })
    for (const [name, args] of [['monitors_edit', { ...at, id: 'gone', threshold: 1 }], ['issues_ignore', { ...at, id: 'gone' }], ['saved_delete', { ...at, id: 'gone' }]] as const) expect((await call(cli, name, args)).json(), name).toMatchObject({ error: 'not_found' })
  })

  it('empties a monitor’s lists for [], and leaves them when they aren’t given', async () => {
    const edit = async (args: object) => (await call(cli, 'monitors_edit', { ...monitor, ...args })).json().monitor as { filters: unknown[]; channelIds: string[] }
    expect(await edit({ filters: ['service=api'] })).toMatchObject({ filters: [{}], channelIds: ['c1'] })
    expect(await edit({ channel: [] })).toMatchObject({ filters: [{}], channelIds: [] })
    expect(await edit({ filters: [] })).toMatchObject({ filters: [] })
  })

  it('turns issue alerts off for no channels, and keeps the channels when they aren’t given', async () => {
    const set = async (args: object) => (await call(cli, 'issues_alerts_set', { ...at, ...args })).json().alerts
    expect(await set({ channel: ['c1'], env: 'production' })).toEqual({ channelIds: ['c1'], includeLogs: false, env: 'production' })
    expect(await set({ logs: true })).toEqual({ channelIds: ['c1'], includeLogs: true, env: 'production' })
    expect(await set({ all_envs: true })).toEqual({ channelIds: ['c1'], includeLogs: true, env: null })
    expect(await set({ channel: [] })).toEqual({ channelIds: [], includeLogs: true, env: null })
  })
})
