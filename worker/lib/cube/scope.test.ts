// The bounds test: every measure and dimension of every cube, as executed and as dry-run, carries the project list,
// the ts window and the __ingest_ts margin; and the scope can't be widened by the query.
import { describe, expect, it } from 'vitest'
import type { Cube } from 'drizzle-cube/server'
import { semanticLayerFor } from './app'
import { inlineParams } from './basin-drizzle'
import { cubes } from './cubes'
import type { CubeContext } from './scope'

const NOW = Date.UTC(2026, 10, 29, 12)
const P1 = { id: 'p1', slug: 'one', name: 'One' }
const P2 = { id: 'p2', slug: 'two', name: 'Two' }
const ctxOf = (projects: CubeContext['projects'], window = { from: NOW - 3600_000, to: NOW }): CubeContext => ({
  projects,
  projectIds: projects.map((p) => p.id),
  scope: projects.length === 1 ? 'project' : 'cross',
  window,
  now: NOW,
  userId: 'u1',
})

function recorder() {
  const seen: string[] = []
  const sl = semanticLayerFor('houston', async (sql) => (seen.push(sql), { rows: [], columns: [] }))
  return { sl, seen }
}

const flat = (s: string) => s.replace(/\s+/g, ' ')
const bounds = (ctx: CubeContext) => {
  const ts = (ms: number) => `TIMESTAMP '${new Date(ms).toISOString()}'`
  return [
    `"project_id" IN (${ctx.projectIds.map((id) => `'${id}'`).join(', ')})`,
    `"ts" >= ${ts(ctx.window.from)}`,
    `"ts" < ${ts(ctx.window.to)}`,
    `"__ingest_ts" >= ${ts(ctx.window.from - 10 * 60_000)}`,
  ]
}

/** One query per member: a measure alone, a dimension with the cube's count, a time dimension by hour. */
function memberQueries(cube: Cube) {
  const qs: { member: string; query: Record<string, unknown> }[] = []
  for (const m of Object.keys(cube.measures)) qs.push({ member: m, query: { measures: [`${cube.name}.${m}`] } })
  for (const [d, def] of Object.entries(cube.dimensions)) {
    const member = `${cube.name}.${d}`
    qs.push({ member: d, query: def.type === 'time' ? { measures: [`${cube.name}.count`], timeDimensions: [{ dimension: member, granularity: 'hour' }] } : { measures: [`${cube.name}.count`], dimensions: [member] } })
  }
  return qs
}

describe('bounds', () => {
  const ctx = ctxOf([P1, P2])
  for (const cube of cubes('houston'))
    it(`every ${cube.name} measure and dimension is bounded, executed and dry-run`, async () => {
      const { sl, seen } = recorder()
      for (const { member, query } of memberQueries(cube)) {
        seen.length = 0
        await sl.executeMultiCubeQuery(query as never, ctx as never)
        expect(seen.length, member).toBeGreaterThan(0)
        for (const sql of seen) for (const b of bounds(ctx)) expect(flat(sql), `${member}: ${b}`).toContain(b)
        const dry = await sl.dryRun(query as never, ctx as never)
        const dsql = flat(inlineParams(dry.sql, dry.params ?? []))
        for (const b of bounds(ctx)) expect(dsql, `${member} (dry run): ${b}`).toContain(b)
      }
    })

  it('adds the __ingest_ts upper bound once the window ends over an hour ago', async () => {
    const old = ctxOf([P1], { from: NOW - 5 * 3600_000, to: NOW - 2 * 3600_000 })
    const { sl, seen } = recorder()
    await sl.executeMultiCubeQuery({ measures: ['Spans.count'] } as never, old as never)
    expect(seen[0]).toContain(`"__ingest_ts" < TIMESTAMP '${new Date(old.window.to + 3600_000).toISOString()}'`)
  })

  it('leaves it out while it would be in the future', async () => {
    const { sl, seen } = recorder()
    await sl.executeMultiCubeQuery({ measures: ['Spans.count'] } as never, ctx as never)
    expect(seen[0]).not.toContain(`"__ingest_ts" <`)
  })
})

describe('scope', () => {
  it('a single-project context names only that project, even when the query filters on another', async () => {
    const one = ctxOf([P1])
    const { sl, seen } = recorder()
    const q = { measures: ['Logs.count'], dimensions: ['Logs.project', 'Logs.projectName'], filters: [{ member: 'Logs.project', operator: 'equals', values: ['two'] }] }
    await sl.executeMultiCubeQuery(q as never, one as never)
    const sql = flat(seen[0])
    expect(sql).toContain(`"project_id" IN ('p1')`)
    expect(sql).not.toContain(`'p2'`)
    expect(sql).not.toContain(`'Two'`)
  })

  it('a filter on projectId only narrows: the IN list stays the context’s', async () => {
    const one = ctxOf([P1])
    const { sl, seen } = recorder()
    await sl.executeMultiCubeQuery({ measures: ['Spans.count'], filters: [{ member: 'Spans.projectId', operator: 'equals', values: ['p2'] }] } as never, one as never)
    expect(flat(seen[0])).toMatch(/"project_id" IN \('p1'\) AND .* AND .*"project_id" = 'p2'/)
  })

  it('maps project ids to slugs and names from the context', async () => {
    const { sl, seen } = recorder()
    await sl.executeMultiCubeQuery({ measures: ['Metrics.count'], dimensions: ['Metrics.project', 'Metrics.projectName'] } as never, ctxOf([P1, P2]) as never)
    const sql = flat(seen[0])
    expect(sql).toContain(`WHEN 'p1' THEN 'one' WHEN 'p2' THEN 'two' END`)
    expect(sql).toContain(`WHEN 'p1' THEN 'One' WHEN 'p2' THEN 'Two' END`)
  })
})

describe('granularity', () => {
  // the dashboards' auto granularity picks any of these from the window; each truncates ts and stays bounded
  for (const g of ['minute', 'hour', 'day', 'week', 'month'])
    it(`${g} buckets ts with DATE_TRUNC`, async () => {
      const ctx = ctxOf([P1])
      const { sl, seen } = recorder()
      await sl.executeMultiCubeQuery({ measures: ['Spans.count'], timeDimensions: [{ dimension: 'Spans.ts', granularity: g }] } as never, ctx as never)
      expect(flat(seen[0])).toContain(`DATE_TRUNC('${g}'`)
      for (const b of bounds(ctx)) expect(flat(seen[0])).toContain(b)
    })
})

describe('json reads', () => {
  // Basin's json_get_* fail the whole query on a json argument over 2000 bytes: every read is guarded to NULL
  const ctx = ctxOf([P1])
  for (const cube of cubes('houston'))
    it(`every ${cube.name} json_get_* read is guarded by octet_length`, async () => {
      const { sl, seen } = recorder()
      let reads = 0
      for (const { member, query } of memberQueries(cube)) {
        seen.length = 0
        await sl.executeMultiCubeQuery(query as never, ctx as never)
        for (const sql of seen.map(flat)) {
          const calls = [...sql.matchAll(/json_get_(?:str|float|bool|int)\(("[^)]*?"), /g)]
          reads += calls.length
          for (const [, col] of calls) expect(sql, member).toContain(`CASE WHEN octet_length(${col}) <= 2000 THEN json_get_`)
          expect(sql.split('json_get_').length - 1, member).toBe(sql.split('octet_length(').length - 1)
        }
      }
      expect(reads).toBeGreaterThan(0)
    })

  it('a json dimension reads as CASE WHEN octet_length(col) <= 2000 THEN json_get_str(col, key) END', async () => {
    const { sl, seen } = recorder()
    await sl.executeMultiCubeQuery({ measures: ['Logs.count'], dimensions: ['Logs.exceptionType'] } as never, ctx as never)
    expect(flat(seen[0])).toMatch(/CASE WHEN octet_length\("houston"\."logs_v1"\."attributes"\) <= 2000 THEN json_get_str\("houston"\."logs_v1"\."attributes", 'exception\.type'\) END/)
  })
})
