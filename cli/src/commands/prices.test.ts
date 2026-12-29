// The `prices` command, run through the real command tree against a faked server.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ModelPricesResponse } from '../../../shared/model-prices.ts'
import { EXIT } from '../errors.ts'
import { buildProgram } from '../program.ts'

let requests: URL[]
let out: string
let err: string
let body: ModelPricesResponse

beforeEach(() => {
  requests = []
  out = err = ''
  body = {
    prices: [
      { provider: 'openai', model: 'model-a\u001b[2J', input: 2, output: 10, from: 'built-in' },
      { provider: 'cloudflare', model: '@cf/x/judge', input: 0.24, output: 0, from: 'fetched' },
    ],
    sync: { host: 'prices.example.com', checkedAt: Date.now() - 3 * 3600_000, nextAt: Date.now() + 21 * 3600_000, builtIn: '2026-12-26' },
  }
  for (const [k, v] of Object.entries({ HOUSTON_CONFIG: '/nonexistent/houston.json', HOUSTON_URL: 'https://houston.example.com', HOUSTON_TOKEN: 'hsc_test', HOUSTON_PROJECT: '', HOUSTON_PROFILE: '' })) vi.stubEnv(k, v)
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
const run = (...args: string[]) => buildProgram().parseAsync(['prices', ...args], { from: 'user' })

it('lists prices without a project, and says when they were synced', async () => {
  await run()
  expect(requests[0].pathname + requests[0].search).toBe('/api/llm/prices')
  expect(out.split('\n').find((l) => l.includes('@cf/x/judge'))).toMatch(/^ *\$0\.24 +– +– +\$0 /)
  expect(out).not.toContain('\u001b[2J')
  expect(err).toContain('3h ago')
  expect(err).toContain('prices.example.com')
})

it('narrows by words and provider, as JSON too', async () => {
  await run('workers', 'judge', '--json')
  expect(JSON.parse(out)).toEqual({ ...body, prices: [body.prices[1]] })
  out = ''
  await run('--provider', 'openai')
  expect(out).toContain('model-a')
  expect(out).not.toContain('judge')
})

it('--url asks nothing; a sort it doesn’t know is invalid', async () => {
  await run('judge', '--sort', 'input', '--url')
  expect(out).toBe('https://houston.example.com/settings/prices?q=judge&sort=input\n')
  await run('--sort', 'nonsense')
  expect(process.exitCode).toBe(EXIT.invalid)
  expect(requests).toHaveLength(0)
})

it('says so when no sync has worked for over a day', async () => {
  body.sync.checkedAt = Date.now() - 30 * 3600_000
  await run()
  expect(err).toContain('over a day')
})
