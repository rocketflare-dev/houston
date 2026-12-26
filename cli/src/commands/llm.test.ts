// The `llm` command, run through the real command tree against a faked server.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LlmStats } from '../../../shared/llm-usage.ts'
import type { LlmUsageResponse } from '../../../shared/query/responses.ts'
import { EXIT } from '../errors.ts'
import { buildProgram } from '../program.ts'

let requests: URL[]
let out: string
let err: string
let body: LlmUsageResponse

const stats = (o: Partial<LlmStats> = {}): LlmStats => ({
  calls: 10, errors: 0, truncated: 0, noUsage: 0, traces: 5, totalNs: 1e9, p50Ns: 1e6, p95Ns: 2e6, maxNs: 3e6,
  tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }, cost: 0.0011, unpriced: { calls: 0, tokens: 0 }, slowest: null, ...o,
})
const shop = { slug: 'shop', name: 'Shop' }
const blog = { slug: 'blog', name: 'Blog' }
const usage = (): LlmUsageResponse => ({
  totals: { ...stats({ unpriced: { calls: 4, tokens: 900 } }), unreadable: 0, cut: false, cutProjects: [] },
  projects: [{ project: blog, ...stats() }, { project: shop, ...stats({ cost: null }) }],
  models: [
    { provider: 'anthropic', model: 'model-a\u001b[2J', projects: [blog, shop].map((project) => ({ project, ...stats() })), billed: [], ...stats() },
    { provider: 'example-ai', model: 'model-b', projects: [{ project: shop, ...stats() }], billed: [], ...stats({ cost: null, unpriced: { calls: 4, tokens: 900 }, p95Ns: 9e9 }) },
    { provider: null, model: 'model-c', projects: [{ project: shop, ...stats() }], billed: [], ...stats({ unpriced: { calls: 0, tokens: 5 } }) },
  ],
  paths: [{ project: blog, path: 'GET /a', ...stats() }, { project: shop, path: null, ...stats({ cost: null }) }],
  services: [{ project: shop, service: 'web', ...stats() }],
  rows: [], series: { bucketSeconds: 1800, buckets: [] },
  prices: { fetched: { host: 'prices.example.com', at: 0, checkedAt: 0, models: 3 }, builtIn: '2026-12-26' }, meta: { ms: 1, bytesScanned: 1, from: 0, to: 1 },
})

beforeEach(() => {
  requests = []
  out = err = ''
  body = usage()
  for (const [k, v] of Object.entries({ HOUSTON_CONFIG: '/nonexistent/houston.json', HOUSTON_URL: 'https://houston.example.com', HOUSTON_TOKEN: 'hsc_test', HOUSTON_PROJECT: 'shop', HOUSTON_PROFILE: '' })) vi.stubEnv(k, v)
  vi.stubGlobal('fetch', async (url: URL) => (requests.push(url), Response.json(body)))
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += s), true))
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += s), true))
})
afterEach(() => {
  process.exitCode = undefined
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const run = (...args: string[]) => buildProgram().parseAsync(['llm', ...args], { from: 'user' })
const line = (what: string) => out.split('\n').find((l) => l.includes(what))!

it('models by cost: small amounts readable, what has no price marked and never $0', async () => {
  await run()
  expect(requests[0].pathname + requests[0].search).toBe('/api/llm/usage?project=shop&last=24h')
  expect(line('model-a')).toMatch(/^ *\$0\.0011 /)
  expect(line('model-b')).toMatch(/^ *unpriced /)
  expect(line('model-c')).toMatch(/^ *≥\$0\.0011 /)
  expect(out).not.toContain('\u001b[2J')
  expect(out).not.toMatch(/\$0(?:\.0+)? /)
  expect(err).toContain('prices.example.com')
  expect(err).toContain('900')
})

it('by path or service, sorted and limited as asked', async () => {
  await run('--by', 'path', '--since', '2h')
  expect(requests[0].search).toBe('?project=shop&last=2h')
  expect(line('(unknown)')).toMatch(/^ *- /)
  out = ''
  await run('--sort', 'p95', '--limit', '1', '--from', '1764324000000', '--to', '1764327600000')
  expect(requests[1].search).toBe('?project=shop&from=1764324000000&to=1764327600000')
  expect(out).toContain('model-b')
  expect(out).not.toContain('model-a')
})

it('--json: the API’s answer, with the chosen list as asked for', async () => {
  await run('--json', '--limit', '1', '--sort', 'p95')
  expect(JSON.parse(out)).toEqual({ ...body, models: [body.models[1]] })
  expect(err).toBe('')
})

it('--url: the page with the same window, grouping and sort, without asking the server', async () => {
  await run('--url')
  await run('--by', 'path', '--sort', 'p95', '--from', '1764324000000', '--to', '1764327600000', '--url')
  expect(out.trim().split('\n')).toEqual([
    'https://houston.example.com/llm?project=shop&last=24h',
    'https://houston.example.com/llm?project=shop&from=1764324000000&to=1764327600000&by=path&sort=p95',
  ])
  expect(requests).toHaveLength(0)
})

it('--all-projects: whose each is, a model once for all of them, and by project', async () => {
  vi.stubEnv('HOUSTON_PROJECT', '')
  await run('--all-projects')
  expect(requests[0].search).toBe('?project=*&last=24h')
  expect(line('model-a')).toMatch(/^blog, shop /)
  out = ''
  await run('--all-projects', '--by', 'path')
  expect(line('GET /a')).toMatch(/^blog /)
  out = ''
  await run('--all-projects', '--by', 'project')
  expect(line('blog')).toMatch(/^ *\$0\.0011 .* blog *$/)
  out = ''
  await run('--all-projects', '--by', 'project', '--url')
  expect(out).toBe('https://houston.example.com/llm?project=*&last=24h&by=project\n')
})

it('says when there is nothing', async () => {
  body = { ...usage(), models: [], totals: { ...stats({ calls: 0, cost: null }), unreadable: 3, cut: false, cutProjects: [] } }
  await run()
  expect(out.trim().split('\n')).toHaveLength(1)
  expect(err).toContain('3 ')
})

it('refuses bad options before asking the server', async () => {
  for (const args of [['--by', 'agent'], ['--sort', 'name'], ['--since', '8d'], ['--limit', '0'], ['--by', 'project'], ['--all-projects', '--project', 'one']]) {
    process.exitCode = undefined
    await run(...args)
    expect(process.exitCode, args.join(' ')).toBe(EXIT.invalid)
  }
  expect(requests).toHaveLength(0)
})
