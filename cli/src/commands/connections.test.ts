// connections and mcp, run through the real command tree against a faked server.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ConnectionsResponse } from '../../../shared/mcp.ts'
import { EXIT } from '../errors.ts'
import { buildProgram } from '../program.ts'

let requests: { method: string; path: string; body: unknown }[]
let answer: () => Response
let out: string

beforeEach(() => {
  requests = []
  out = ''
  for (const [k, v] of Object.entries({ HOUSTON_CONFIG: '/nonexistent/houston.json', HOUSTON_URL: 'https://houston.example.com', HOUSTON_TOKEN: 'hsc_test', HOUSTON_PROJECT: '', HOUSTON_PROFILE: '' })) vi.stubEnv(k, v)
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => (requests.push({ method: init.method!, path: url.pathname, body: init.body && JSON.parse(String(init.body)) }), answer()))
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += s), true))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  process.exitCode = undefined
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const run = (...args: string[]) => buildProgram().parseAsync(args, { from: 'user' })

const list: ConnectionsResponse = {
  connections: [{ id: 'g1', clientName: 'An\u001b[2Japp', clientHost: 'app.example.com', scopes: ['mcp:read'], createdAt: 1e12, lastUsedAt: 1e12, expiresAt: 1e12, revokedAt: null, revokeReason: null }],
  server: { enabled: true, url: 'https://houston.example.com/mcp' },
}

it('lists connections, the app’s name made inert, and under --json as the API gave them', async () => {
  answer = () => Response.json(list)
  await run('connections', 'list')
  expect(out).toContain('app.example.com')
  expect(out).not.toContain('\u001b[2J')
  out = ''
  await run('--json', 'connections', 'list')
  expect(JSON.parse(out)).toEqual(list)
})

it('revokes by id; someone else’s is exit 3', async () => {
  answer = () => Response.json({ error: 'not_found' }, { status: 404 })
  await run('connections', 'revoke', 'g 1')
  expect(requests).toEqual([{ method: 'DELETE', path: '/api/connections/g%201', body: undefined }])
  expect(process.exitCode).toBe(EXIT.notFound)
})

it('reads and turns the switch', async () => {
  answer = () => Response.json({ enabled: false, url: 'https://houston.example.com/mcp' })
  await run('mcp', 'status')
  await run('mcp', 'disable')
  await run('mcp', 'enable')
  expect(requests.map((r) => [r.method, r.body])).toEqual([['GET', undefined], ['PUT', { enabled: false }], ['PUT', { enabled: true }]])
  expect(out).toContain('https://houston.example.com/mcp')
})
