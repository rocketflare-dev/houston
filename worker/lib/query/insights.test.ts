import { describe, expect, it } from 'vitest'
import { compileHistogram, CompileError, INGEST_MARGIN } from './compile'
import { compileDbQueries, compileLlmUsage, ENTRY_LEAD_MS, llmSetOf, REPEATS, truncatedSql, uncachedSql } from './insights'
import { migratedDb } from '../test-d1'
import { splitTokens } from '../../../otel/src/pricing'
import { querySchema } from '../../../shared/query/ast'

const NOW = Date.parse('2026-11-28T12:00:00.000Z')
const at = { now: NOW, namespace: 'houston' }
const ctx = { projectIds: ["p'1"], ...at }
/** Every project (`?project=*`), when there are several. */
const all = { projectIds: ["p'1", 'p2', 'p3'], ...at }
const range = { from: NOW - 2 * 86400_000, to: NOW - 86400_000 }
const { bucketSeconds, repeats, ...rest } = compileDbQueries(range, ctx)
const sqls = { ...rest, repeats: repeats! }
const { bucketSeconds: llmBucketSeconds, ...llm } = compileLlmUsage(range, ctx)
const { bucketSeconds: _d, repeats: noRepeats, ...dbAll } = compileDbQueries(range, all)
const { bucketSeconds: _l, ...llmAll } = compileLlmUsage(range, all)
const named = (what: string, o: Record<string, string>) => Object.entries(o).map(([k, sql]) => ({ name: `${what} ${k}`, sql }))
const one = [...named('db', sqls), ...named('llm', llm)]
const several = [...named('db', dbAll), ...named('llm', llmAll)]
const every = [...one.map((q) => ({ ...q, scope: `"project_id" = 'p''1'` })), ...several.map((q) => ({ name: `${q.name}, every project`, sql: q.sql, scope: `"project_id" IN ('p''1', 'p2', 'p3')` }))]
/** These read the entry spans too, first and from a little earlier. */
const withPaths = (name: string) => /^(db callers|llm usage)/.test(name)
const T = (ms: number) => `TIMESTAMP '${new Date(ms).toISOString()}'`

/** Each table reference with the conditions of its own WHERE. */
const reads = (sql: string) => [...sql.matchAll(/FROM "houston"\."spans_v1"\nWHERE ([^\n]*(?:\n  AND [^\n]*)*)/g)].map((m) => m[1].split('\n  AND '))

describe('every query', () => {
  it.each(every)('$name: every table reference has the project, ts and ingest bounds', ({ name, sql, scope }) => {
    const found = reads(sql)
    expect(found.length).toBe(sql.split('spans_v1').length - 1) // none read any other way
    expect(found.length).toBe(withPaths(name) ? 2 : 1)
    for (const [i, w] of found.entries()) {
      const from = withPaths(name) && i === 0 ? range.from - ENTRY_LEAD_MS : range.from // the entry spans
      expect(w.slice(0, 5)).toEqual([
        scope,
        `"ts" >= ${T(from)}`,
        `"ts" < ${T(range.to)}`,
        `"__ingest_ts" >= ${T(from - INGEST_MARGIN.beforeMs)}`,
        `"__ingest_ts" < ${T(range.to + INGEST_MARGIN.afterMs)}`,
      ])
    }
  })

  it.each(every)('$name: guards every json read, and has a limit', ({ name, sql }) => {
    const guarded = /CASE WHEN octet_length\("attributes"\) <= 2000 THEN json_(?:get_\w+|as_text)\("attributes", '[^']+'\) END/g
    if (!name.startsWith('llm unreadable')) expect(sql).toMatch(guarded)
    expect(sql.replace(guarded, '')).not.toMatch(/json_/)
    expect(sql).toMatch(/\nLIMIT \d+$/)
  })

  it('no project or an empty window, no query', () => {
    for (const compile of [compileDbQueries, compileLlmUsage]) {
      for (const projectIds of [[], [''], ['p2', '']]) expect(() => compile(range, { ...at, projectIds })).toThrow(CompileError)
      expect(() => compile({ from: NOW, to: NOW }, ctx)).toThrow(CompileError)
    }
  })
})

describe('several projects', () => {
  it('joins and windows go by project as well as by trace', () => {
    for (const { sql } of several) {
      const on = [...sql.matchAll(/LEFT JOIN ("\w+") ON ([^\n]*)/g)]
      for (const [, , cond] of on) expect(cond).toMatch(/^("\w+")\."project_id" = ("\w+")\."project_id" AND \1\."trace_id" = \2\."trace_id"/)
      expect(on.length).toBe(sql.split('JOIN').length - 1)
      for (const [, by] of sql.matchAll(/PARTITION BY ("trace_id"|"project_id"[^)]*)/g)) expect(by).toMatch(/^"project_id"/)
    }
    expect(llmAll.usage.split('LEFT JOIN')).toHaveLength(3)
    expect(dbAll.callers).toContain('LEFT JOIN "entry" ON "s"."project_id" = "entry"."project_id"')
    expect(dbAll.statements).toMatch(/PARTITION BY "project_id", "trace_id" ORDER BY/)
  })

  it('entries, statements and callers are grouped per project', () => {
    for (const sql of [dbAll.callers, llmAll.usage]) expect(sql).toMatch(/"entry" AS \(\nSELECT "project_id", "trace_id",[^]*?GROUP BY 1, 2\n\)/)
    expect(dbAll.statements).toMatch(/SELECT "project_id",\n {2}"k",[^]*FROM "s"\nGROUP BY 1, 2\n/)
    expect(dbAll.callers).toMatch(/SELECT "s"\."project_id" AS "project_id", [^]*GROUP BY 1, 2, 3\n/)
    expect(noRepeats).toBeNull()
  })

  it('one project’s SQL has nothing of it', () => {
    for (const { sql } of one) expect(sql.replaceAll(`"project_id" = 'p''1'`, '')).not.toMatch(/project_id|"place"|"groups"/)
  })

  // the last step of `statements`, run on made-up groups
  const kept = (groups: { project_id: string; k: string; total_ns: number; p95_ns: number }[], n: number) => {
    const db = migratedDb()
    const last = dbAll.statements.slice(dbAll.statements.indexOf('SELECT *,')).replace('least(', 'min(').replace(/LIMIT \d+$/, `LIMIT ${n}`)
    const zero = ['p50_ns', 'max_ns', 'calls', 'errors', 'error_ns', 'slow_over_ns', 'slow_first_over_ns', REPEATS.p95, 'rows_sum', 'rows_calls']
    db.exec(`CREATE TABLE "grouped" (project_id, k, total_ns, p95_ns, ${zero.join(', ')})`)
    const add = db.prepare(`INSERT INTO "grouped" VALUES (?, ?, ?, ?, ${zero.map(() => 'NULL').join(', ')})`)
    for (const g of groups) add.run(g.project_id, g.k, g.total_ns, g.p95_ns)
    return db.prepare(last).all() as { project_id: string; k: string; groups: number }[]
  }
  it('cuts to each project’s first rows and the true first ones by each signal', () => {
    const busy = Array.from({ length: 400 }, (_, i) => ({ project_id: 'busy', k: `b${i}`, total_ns: 1e9 - i, p95_ns: 10 }))
    const rare = [1, 2, 3].map((i) => ({ project_id: 'busy', k: `rare${i}`, total_ns: i, p95_ns: 1e6 - i }))
    const quiet = [1, 2, 3].map((i) => ({ project_id: 'quiet', k: `q${i}`, total_ns: i, p95_ns: 1 }))
    const rows = kept([...busy, ...rare, ...quiet], 60)
    expect(rows).toHaveLength(60)
    const keys = rows.map((r) => r.k)
    expect(keys).toEqual(expect.arrayContaining(['b0', 'b1', 'b2', 'rare1', 'rare2', 'rare3', 'q1', 'q2', 'q3']))
    expect(rows.find((r) => r.k === 'b0')!.groups).toBe(403)
    expect(rows.find((r) => r.k === 'q1')!.groups).toBe(3)
  })
})

describe('compileDbQueries', () => {
  it('leaves transaction wrappers out of every query', () => {
    for (const sql of Object.values(sqls)) expect(sql).toContain(`COALESCE("name", '') <> 'transaction'`)
  })

  it('buckets as the histogram does', () => {
    const h = compileHistogram(querySchema.parse({ signal: 'spans', timeRange: range }), { projectId: 'p1', ...at })
    expect(bucketSeconds).toBe(h.bucketSeconds)
    expect(/date_bin\([^)]*\)/.exec(sqls.series)![0]).toBe(/date_bin\([^)]*\)/.exec(h.sql)![0])
  })
})

describe('compileLlmUsage', () => {
  const db = migratedDb()
  // SQLite has strpos under another name
  const value = (sql: string) => (db.prepare(`SELECT ${sql.replaceAll('strpos(', 'instr(')} AS v`).get() as { v: unknown }).v

  it.each([
    // input, cache read, cache write → uncached input
    [100, 0, 0, 100],
    [2, 21_000, 0, 2], // cached tokens left out
    [21_002, 21_000, 0, 2], // and counted in
    [21_000, 21_000, 0, 0],
    [20_999, 21_000, 0, 20_999],
    [500, 300, 200, 0],
    [499, 300, 200, 499],
    [700, null, 200, 500],
    [null, 300, null, 0],
    [null, null, null, 0],
    [5000, 100, null, 4900], // the rule's limit: a sender that leaves them out is read as counting them in
  ])('splits a call’s tokens as splitTokens does: %s, %s, %s', (input, read, write, uncached) => {
    expect(splitTokens(input ?? undefined, 7, read ?? undefined, write ?? undefined)).toEqual({ input: uncached, output: 7, cacheRead: read ?? 0, cacheWrite: write ?? 0 })
    expect(value(uncachedSql(String(input), String(read), String(write)))).toBe(uncached)
  })

  it('splits per call, before anything is summed', () => {
    for (const sql of [llm.usage, llm.series]) {
      expect(sql).toContain('SUM("uncached")')
      expect(sql).not.toContain('SUM("input")')
      expect(sql.indexOf('AS "uncached"')).toBeLessThan(sql.indexOf('SUM('))
    }
  })

  it('knows a reply cut at the token limit, given as a string or a list', () => {
    for (const yes of ['length', 'max_tokens', '["length"]', '["stop","max_tokens"]', '["max_output_tokens"]']) expect(value(truncatedSql(`'${yes}'`)), yes).toBe(1)
    for (const no of ['stop', '["stop"]', '["tool_use"]', '[]', '["lengthy"]']) expect(value(truncatedSql(`'${no}'`)), no).toBe(0)
  })

  it('tells every grouping apart, each with a split by what sets the price', () => {
    const sets = /GROUPING SETS \((.*)\)\n/.exec(llm.usage)![1].match(/\([^)]*\)/g)!
    const cols = ['provider', 'model', 'billed', 'operation', 'path', 'service', 'agent']
    const found = sets.map((x) => llmSetOf(cols.reduce((m, c) => m * 2 + (x.includes(`"${c}"`) ? 0 : 1), 0)))
    expect(found.map((x) => `${x?.of}${x?.cost ? ' cost' : ''}`).sort()).toEqual(['model', 'path', 'path cost', 'row', 'row cost', 'service', 'service cost', 'total', 'total cost'])
    for (const [i, x] of found.entries()) if (x?.cost) expect(sets[i]).toMatch(/"provider", "model", "billed"/)
    expect(llmSetOf(3)).toBeUndefined()
  })

  it('over several projects: a model once for all of them, the rest per project', () => {
    const sets = /GROUPING SETS \((.*)\)\n/.exec(llmAll.usage)![1].match(/\([^)]*\)/g)!
    const cols = /GROUPING\(([^)]*)\) AS "g"/.exec(llmAll.usage)![1].split(', ')
    const found = sets.map((x) => ({ x, set: llmSetOf(cols.reduce((m, c) => m * 2 + (x.includes(c) ? 0 : 1), 0), true)! }))
    expect(found.map(({ set }) => `${set.of}${set.cost ? ' cost' : ''}`).sort()).toEqual(['model', 'path', 'path cost', 'project', 'project cost', 'projectModel', 'row', 'row cost', 'service', 'service cost', 'total', 'total cost'])
    for (const { x, set } of found) {
      expect(x.includes('"project_id"'), x).toBe(set.of !== 'total' && set.of !== 'model')
      if (set.cost) expect(x).toMatch(/"provider", "model", "billed"/)
    }
  })

  it('leaves out what only holds calls, and the outer of two spans for one call', () => {
    for (const sql of [llm.usage, llm.series]) {
      for (const op of ['invoke_agent', 'invoke_workflow', 'create_agent', 'execute_tool']) expect(sql).not.toContain(op)
      expect(sql).toMatch(/LEFT JOIN "inner" ON .*"parent_span_id" = "c"\."span_id" AND "inner"\."model" = .*\nWHERE "inner"\."trace_id" IS NULL/)
    }
  })

  it('buckets as the database queries do', () => expect(llmBucketSeconds).toBe(bucketSeconds))
})
