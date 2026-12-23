// The commands that cover every project, run through the real command tree against a faked server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OverviewResponse } from '../../../shared/overview.ts'
import { EXIT } from '../errors.ts'
import { buildProgram } from '../program.ts'

let requests: URL[]
let answer: unknown
let out: string

beforeEach(() => {
  requests = []
  out = ''
  for (const [k, v] of Object.entries({ HOUSTON_CONFIG: '/nonexistent/houston.json', HOUSTON_URL: 'https://houston.example.com', HOUSTON_TOKEN: 'hsc_test', HOUSTON_PROJECT: '', HOUSTON_PROFILE: '' })) vi.stubEnv(k, v)
  vi.stubGlobal('fetch', async (url: URL) => (requests.push(url), Response.json(answer)))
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

const shop = { id: 'p1', name: 'Shop', slug: 'shop' }
const issue = { id: 'i1', project: shop, service: 'api', env: 'production', kind: 'exception', type: 'Boom', title: 'Boom: it broke', culprit: null, version: 'v1', status: 'open', firstSeen: 1e12, lastSeen: 1e12, resolvedAt: null, regressedAt: null, regressed: false, stillOccurring: false, isNew: true, count: 37, spark: [37] } as const
const monitor = { id: 'm1', project: shop, name: 'Too many errors', signal: 'logs', agg: { fn: 'count' }, op: 'gt', threshold: 5, windowMs: 300_000, mutedUntil: null } as const

describe('--all-projects', () => {
  it('lists every project’s issues without a default project, saying whose they are', async () => {
    answer = { issues: [issue], truncated: false, filters: { status: 'open', service: null, env: null }, capacity: { issues: 1, max: 5000, full: false, fullProjects: [] }, recording: true }
    await run('issues', 'list', '--all-projects')
    expect(requests[0].searchParams.get('project')).toBe('*')
    expect(out).toContain('shop')
    out = ''
    await run('issues', 'list', '--project', 'shop')
    expect(requests[1].searchParams.get('project')).toBe('shop')
    expect(out).toContain('i1')
    expect(out).not.toContain('shop')
  })

  it('links to every project’s issues', async () => {
    await run('issues', 'list', '--all-projects', '--url')
    expect(new URL(out.trim()).searchParams.get('project')).toBe('*')
    expect(requests).toEqual([])
  })

  it('lists every project’s monitors', async () => {
    answer = { monitors: [{ ...monitor, status: { state: 'firing', since: 1e12, lastValue: 9, lastEvalAt: 1e12, nextEvalAt: 0, errors: 0, lastError: null } }] }
    await run('monitors', 'list', '--all-projects')
    expect(requests[0].searchParams.get('project')).toBe('*')
    expect(out).toContain('shop')
  })

  it.each(['issues', 'monitors'])('%s list refuses it beside --project, and needs one of them', async (area) => {
    await run('--project', 'shop', area, 'list', '--all-projects')
    expect(process.exitCode).toBe(EXIT.invalid)
    process.exitCode = undefined
    await run(area, 'list')
    expect(process.exitCode).toBe(EXIT.invalid)
    expect(requests).toEqual([])
  })
})

describe('overview', () => {
  const calm: OverviewResponse = {
    window: { from: 0, to: 1 },
    series: { from: 0, stepMs: 3_600_000, points: 1 },
    recording: true,
    projects: [{ ...shop, issues: { open: 0, new: 0, regressed: 0 }, monitors: { total: 0, firing: 0, error: 0 }, received: { accepted: 0, rejected: 0, failed: 0 } }],
    attention: { monitors: [], issues: [], moreIssues: 0 },
  }

  it('needs no project, and prints what needs attention with the ids to follow up', async () => {
    answer = { ...calm, attention: { monitors: [{ ...monitor, state: 'firing', since: 1e12, lastValue: 9, lastError: null }], issues: [issue], moreIssues: 4 } }
    await run('overview')
    expect(requests.map((u) => u.pathname + u.search)).toEqual(['/api/overview'])
    for (const s of ['m1', 'firing', 'i1', 'new', '37', '4', 'shop']) expect(out).toContain(s)
  })

  it('prints the projects when nothing is wrong, and the API’s JSON under --json', async () => {
    answer = calm
    await run('overview')
    expect(out).toContain('shop')
    out = ''
    await run('overview', '--json')
    expect(JSON.parse(out)).toEqual(calm)
  })
})
