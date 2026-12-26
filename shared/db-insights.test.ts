import { describe, expect, it } from 'vitest'
import { BUSY_SHARE, candidateEvidence, CONNECTION_MIN_SLOW, DB_KINDS, dbCandidates, exampleTraces, FAILING_MIN, MANY_ROWS, MIN_CALLS, MIN_CALLS_SLOW, REPEATS_P95, SLOW_NS, sortStatements, type DbProject, type DbStatement, type DbTotals } from './db-insights.ts'

const ref = (n: number) => ({ traceId: String(n).repeat(32), spanId: null, ts: '2026-11-28T10:00:00.000Z' })
const shop = { slug: 'shop', name: 'Shop' }
const blog = { slug: 'blog', name: 'Blog' }
/** A statement no rule picks: a small share of the time, fast, once per trace. */
const statement = (o: Partial<DbStatement> = {}): DbStatement => ({
  project: shop,
  id: 'a'.repeat(32),
  idKind: 'hash',
  approximate: false,
  summary: 'SELECT orders',
  spanName: 'SELECT orders',
  operation: 'SELECT',
  table: 'orders',
  system: 'postgresql',
  services: ['api'],
  calls: 1000,
  totalNs: 5e9,
  p50Ns: 4e6,
  p95Ns: 9e6,
  maxNs: 2e7,
  errors: 0,
  errorNs: 0,
  rows: { avg: 3, max: 10 },
  perTrace: { traces: 1000, calls: 1000, p95: 1, max: 1 },
  slow: { calls: 0, first: 0, alone: 0, overNs: 0, firstOverNs: 0 },
  callers: [],
  moreCallers: 0,
  traces: { slowest: ref(1), repeats: ref(2), error: ref(3), rows: ref(4), slowFirst: ref(5) },
  ...o,
})
const totals: DbTotals = { calls: 1e5, totalNs: 1e12, p95Ns: 1e7, errors: 0, traces: 1e4, statements: 9, unreadable: 0, truncated: false }
const of = (t: Partial<DbTotals> = {}, project = shop): DbProject => ({ project, totals: { ...totals, ...t } })
const found = (o: Partial<DbStatement>, t: Partial<DbTotals> = {}) => dbCandidates([statement(o)], [of(t)])
const kinds = (o: Partial<DbStatement>, t: Partial<DbTotals> = {}) => found(o, t).map((c) => c.kind)

const slow = (calls: number, firstOnes = 0, alone = 0) => ({ calls, first: firstOnes, alone, overNs: calls * 1e8, firstOverNs: firstOnes * 1e8 })

describe('dbCandidates', () => {
  it('leaves an ordinary statement alone', () => expect(kinds({})).toEqual([]))

  it('repeated: from REPEATS_P95 calls per trace, at stake all but one call per trace', () => {
    const at = (p95: number) => ({ perTrace: { traces: 100, calls: 1000, p95, max: 40 } })
    expect(kinds(at(REPEATS_P95 - 0.1))).toEqual([])
    const [c] = found(at(REPEATS_P95))
    expect(c).toMatchObject({ kind: 'repeated', timeAtStakeNs: 4.5e9, trace: ref(2), evidence: { p95PerTrace: REPEATS_P95, maxPerTrace: 40, traces: 100, calls: 1000 } })
  })

  it('slow: from a p95 of SLOW_NS, at stake the time above it', () => {
    expect(kinds({ p95Ns: SLOW_NS - 1, slow: slow(40) })).toEqual([])
    expect(found({ p95Ns: SLOW_NS, slow: slow(50) })).toMatchObject([{ kind: 'slow', timeAtStakeNs: 5e9, trace: ref(1) }])
  })

  it('percentiles need MIN_CALLS', () => {
    const p95Ns = SLOW_NS * 2
    const perTrace = { traces: 1, calls: MIN_CALLS, p95: 19, max: 19 }
    expect(kinds({ calls: MIN_CALLS - 1, p95Ns, perTrace, slow: slow(2) })).toEqual([])
    expect(kinds({ calls: MIN_CALLS, p95Ns, perTrace, slow: slow(2) }).sort()).toEqual(['repeated', 'slow'])
  })

  it('slow with few calls: by the median, from MIN_CALLS_SLOW', () => {
    const few = (calls: number, p50Ns: number) => kinds({ calls, p50Ns, p95Ns: SLOW_NS * 4, slow: slow(3) })
    expect(few(MIN_CALLS_SLOW, SLOW_NS)).toEqual(['slow'])
    expect(few(MIN_CALLS_SLOW - 1, SLOW_NS)).toEqual([])
    expect(few(MIN_CALLS_SLOW, SLOW_NS - 1)).toEqual([])
  })

  it('repeated stands for busy', () => {
    const o = { perTrace: { traces: 10, calls: 1000, p95: 100, max: 100 } }
    expect(kinds(o, { totalNs: 5e9 })).toEqual(['repeated'])
  })

  it('connection instead of slow, from FIRST_SHARE of the slow calls being first in their trace', () => {
    const p95Ns = SLOW_NS * 4
    expect(kinds({ p95Ns, slow: slow(100, 79) })).toEqual(['slow'])
    expect(found({ p95Ns, slow: slow(100, 80) })).toMatchObject([{ kind: 'connection', timeAtStakeNs: 8e9, trace: ref(5) }])
  })

  it('connection: a few slow calls among fast ones count, from CONNECTION_MIN_SLOW', () => {
    expect(kinds({ slow: slow(CONNECTION_MIN_SLOW - 1, CONNECTION_MIN_SLOW - 1) })).toEqual([])
    expect(kinds({ slow: slow(CONNECTION_MIN_SLOW, CONNECTION_MIN_SLOW) })).toEqual(['connection'])
  })

  it('a slow statement alone in its traces stays slow, with a longer next step', () => {
    const usual = found({ p95Ns: SLOW_NS, slow: slow(100) })[0]
    const alone = found({ p95Ns: SLOW_NS, slow: slow(100, 0, 90) })[0]
    expect([usual.kind, alone.kind]).toEqual(['slow', 'slow'])
    expect(alone.next.length).toBeGreaterThan(usual.next.length)
  })

  it('busy: from BUSY_SHARE of the database time, when each call is fast', () => {
    const totalNs = 5e9
    expect(kinds({ totalNs }, { totalNs: totalNs / BUSY_SHARE + 1e6 })).toEqual([])
    expect(found({ totalNs }, { totalNs: totalNs / BUSY_SHARE })).toMatchObject([{ kind: 'busy', timeAtStakeNs: totalNs }])
    expect(kinds({ totalNs, p95Ns: SLOW_NS, slow: slow(50) }, { totalNs })).toEqual(['slow'])
    expect(kinds({ totalNs, calls: MIN_CALLS - 1 }, { totalNs })).toEqual([])
    expect(kinds({ totalNs: 0 }, { totalNs: 0 })).toEqual([])
  })

  it('rows: from MANY_ROWS on average, at stake the share above it', () => {
    expect(kinds({ rows: { avg: MANY_ROWS - 1, max: 1e5 } })).toEqual([])
    expect(kinds({ rows: null })).toEqual([])
    expect(kinds({ rows: { avg: MANY_ROWS, max: MANY_ROWS } })).toEqual(['rows'])
    expect(found({ rows: { avg: MANY_ROWS * 4, max: 1e5 } })).toMatchObject([{ timeAtStakeNs: 3.75e9, trace: ref(4) }])
  })

  it('failing: FAILING_MIN errors and FAILING_RATIO of the calls', () => {
    expect(kinds({ calls: 100, errors: FAILING_MIN - 1 })).toEqual([])
    expect(kinds({ calls: 501, errors: 5 })).toEqual([])
    expect(found({ calls: 500, errors: 5, errorNs: 7 })).toMatchObject([{ kind: 'failing', timeAtStakeNs: 7, trace: ref(3) }])
  })

  it('orders by time at stake, one statement under several kinds', () => {
    const a = statement({ id: 'a'.repeat(32), rows: { avg: 5000, max: 5000 }, perTrace: { traces: 10, calls: 1000, p95: 100, max: 100 } })
    const b = statement({ id: 'b'.repeat(32), totalNs: 9e10, p95Ns: SLOW_NS, slow: { ...slow(10), overNs: 8e10 } })
    const list = dbCandidates([a, b], [of()])
    expect(list.map((c) => [c.id[0], c.kind])).toEqual([['b', 'slow'], ['a', 'repeated'], ['a', 'rows']])
  })

  it('busy is a share of its own project’s time, never of all of them', () => {
    const small = statement({ project: blog, totalNs: 2e9 })
    const big = statement({ totalNs: 5e9 })
    const list = dbCandidates([big, small], [of({ totalNs: 1e12 }), of({ totalNs: 4e9 }, blog)])
    expect(list).toMatchObject([{ kind: 'busy', project: blog, evidence: { share: 0.5 } }])
    expect(candidateEvidence(list[0], true)).not.toBe(candidateEvidence(list[0]))
  })

  it('ranks over all projects, the same statement of two of them twice', () => {
    const at = (project: typeof shop, overNs: number) => statement({ project, p95Ns: SLOW_NS, slow: { ...slow(50), overNs } })
    const list = dbCandidates([at(shop, 1e9), at(blog, 9e9)], [of(), of({}, blog)])
    expect(list.map((c) => [c.project.slug, c.id, c.timeAtStakeNs])).toEqual([['blog', 'a'.repeat(32), 9e9], ['shop', 'a'.repeat(32), 1e9]])
  })

  it('has evidence in words for every kind', () => {
    const all = dbCandidates(
      [
        statement({ p95Ns: SLOW_NS, slow: slow(50), rows: { avg: 900, max: 900 }, errors: 50, perTrace: { traces: 10, calls: 1000, p95: 100, max: 100 } }),
        statement({ slow: slow(9, 9) }),
      ],
      [of({ totalNs: 1e10 })],
    )
    expect(new Set(all.map((c) => c.kind))).toEqual(new Set(DB_KINDS))
    for (const c of all) expect(candidateEvidence(c)).not.toMatch(/NaN|undefined|–/)
  })
})

it('sortStatements: by each key, then by total time', () => {
  const list = [statement({ id: '1', totalNs: 1, p95Ns: 9 }), statement({ id: '2', totalNs: 3, calls: 2000 }), statement({ id: '3', totalNs: 2, perTrace: { traces: 1, calls: 1, p95: 7, max: 7 } })]
  const ids = (by: Parameters<typeof sortStatements>[1]) => sortStatements(list, by).map((s) => s.id).join('')
  expect([ids('total'), ids('p95'), ids('calls'), ids('repeats')]).toEqual(['231', '231', '231', '321'])
})

it('sortStatements: names A to Z, and no value stays last when reversed', () => {
  const list = [statement({ id: '1', summary: 'b', rows: null }), statement({ id: '2', summary: 'a' }), statement({ id: '3', summary: 'c', rows: { avg: 9, max: 9 } })]
  const ids = (...a: [Parameters<typeof sortStatements>[1], boolean?]) => sortStatements(list, ...a).map((s) => s.id).join('')
  expect([ids('statement'), ids('statement', true), ids('rows'), ids('rows', true)]).toEqual(['213', '312', '321', '231'])
})

it('exampleTraces: what there is, repeats only when something repeats', () => {
  const traces = { slowest: ref(1), repeats: ref(2), error: null, rows: null, slowFirst: null }
  expect(exampleTraces(statement({ traces })).map((x) => x.trace)).toEqual([ref(1)])
  expect(exampleTraces(statement({ traces, perTrace: { traces: 1, calls: 5, p95: 5, max: 5 } })).map((x) => x.trace)).toEqual([ref(1), ref(2)])
})
