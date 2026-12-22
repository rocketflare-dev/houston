import { describe, expect, it } from 'vitest'
import { querySchema, type QueryInput } from '../../../shared/query/ast'
import { FIXTURES, type MatchFixture } from '../../../shared/query/match.fixtures'
import { COLUMNS, JSON_COLUMNS } from '../../../shared/query/ast'
import { filterClauses, compileEvents, compileFacet, compileHistogram, compileQuery, compileSeries, compileServices, compileTrace, CompileError, HARD_LIMIT, INGEST_MARGIN, pickBucket, TOP_SERIES, str, TRACE_LIMIT, TRACE_WINDOW_MS, compileTraceErrors, TRACE_ERRORS_MAX, TRACE_ERRORS_PAD_MS, TRACE_ROOT_PAD, TRACE_ROOT_MAX_MS } from './compile'

const NOW = Date.parse('2026-11-28T12:00:00.000Z')
const ctx = { projectId: 'p1', now: NOW, namespace: 'houston' }
const q = (input: Partial<QueryInput> & Pick<QueryInput, 'signal'>) => querySchema.parse({ timeRange: { last: '1h' }, ...input })
const parse = (input: unknown) => querySchema.safeParse(input)

/** A json read as compiled: NULL when the document is over Basin's json limit. */
const jr = (col: string, read: string) => `CASE WHEN octet_length("${col}") <= 2000 THEN ${read} END`
const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Splits WHERE clauses so tests can check them one by one. */
const clauses = (sql: string) => sql.split('\n').filter((l) => l.startsWith('WHERE ') || l.startsWith('  AND ')).map((l) => l.replace(/^(WHERE|  AND) /, ''))

describe('compileQuery', () => {
  it('rows: every column but project_id, newest first, scoped to the project and window', () => {
    const { sql, from, to } = compileQuery(q({ signal: 'logs' }), ctx)
    expect(sql).toMatchInlineSnapshot(`
      "SELECT "ts", "service", "severity", "severity_number", "severity_text", "body", "event_name", "trace_id", "span_id", "http_method", "http_route", "http_status", "env", "host", "service_version", "scope", "resource", "attributes"
      FROM "houston"."logs_v1"
      WHERE "project_id" = 'p1'
        AND "ts" >= TIMESTAMP '2026-11-28T11:00:00.000Z'
        AND "ts" < TIMESTAMP '2026-11-28T12:00:00.000Z'
        AND "__ingest_ts" >= TIMESTAMP '2026-11-28T10:50:00.000Z'
      ORDER BY "ts" DESC
      LIMIT 100"
    `)
    expect([from, to]).toEqual([NOW - 3600_000, NOW])
  })

  it('always has the project, the ts window and the ingest margin, whatever the query', () => {
    const shapes: QueryInput[] = [
      { signal: 'logs', timeRange: { last: '5m' } },
      { signal: 'spans', timeRange: { last: '7d' }, agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['service'] },
      { signal: 'metrics', timeRange: { from: NOW - 7200_000, to: NOW - 3600_000 }, filters: [{ field: 'name', op: 'eq', value: 'x' }] },
    ]
    for (const s of shapes) {
      const parsed = querySchema.parse(s)
      for (const sql of [compileQuery(parsed, ctx).sql, compileHistogram(parsed, ctx).sql, compileFacet(parsed, 'service', ctx).sql]) {
        const w = clauses(sql)
        expect(w[0]).toBe(`"project_id" = 'p1'`)
        expect(w.some((c) => c.startsWith('"ts" >= TIMESTAMP '))).toBe(true)
        expect(w.some((c) => c.startsWith('"ts" < TIMESTAMP '))).toBe(true)
        expect(w.some((c) => c.startsWith('"__ingest_ts" >= TIMESTAMP '))).toBe(true)
        expect(sql).toMatch(/\nLIMIT \d+$/)
      }
    }
  })

  it('the ingest window: from − margin, and to + margin only when that is in the past', () => {
    const recent = clauses(compileQuery(q({ signal: 'logs', timeRange: { from: NOW - 600_000, to: NOW - 60_000 } }), ctx).sql)
    expect(recent.filter((c) => c.startsWith('"__ingest_ts"'))).toEqual([`"__ingest_ts" >= TIMESTAMP '${new Date(NOW - 600_000 - INGEST_MARGIN.beforeMs).toISOString()}'`])
    const old = clauses(compileQuery(q({ signal: 'logs', timeRange: { from: NOW - 86400_000, to: NOW - 82800_000 } }), ctx).sql)
    expect(old.filter((c) => c.startsWith('"__ingest_ts"'))).toEqual([
      `"__ingest_ts" >= TIMESTAMP '${new Date(NOW - 86400_000 - INGEST_MARGIN.beforeMs).toISOString()}'`,
      `"__ingest_ts" < TIMESTAMP '${new Date(NOW - 82800_000 + INGEST_MARGIN.afterMs).toISOString()}'`,
    ])
  })

  it('no project, no query', () => {
    expect(() => compileQuery(q({ signal: 'logs' }), { ...ctx, projectId: '' })).toThrow(CompileError)
  })

  it('filters by kind: columns, attributes by value type, absent counts as not equal', () => {
    const { sql } = compileQuery(
      q({
        signal: 'logs',
        filters: [
          { field: 'service', op: 'in', value: ['api', 'web'] },
          { field: 'severity_number', op: 'gte', value: 17 },
          { field: 'attr.url.path', op: 'eq', value: '/orders/:id' },
          { field: 'attr.duration_ms', op: 'gt', value: 250.5 },
          { field: 'attr.retryable', op: 'eq', value: true },
          { field: 'res.cloud.region', op: 'neq', value: 'eu-west-1' },
          { field: 'attr.error.type', op: 'exists' },
          { field: 'trace_id', op: 'exists', value: false },
          { field: 'body', op: 'contains', value: 'Timed Out' },
          { field: 'host', op: 'starts_with', value: 'gw-' },
          { field: 'env', op: 'not_in', value: ['dev'] },
        ],
        search: 'ECONN',
      }),
      ctx,
    )
    expect(clauses(sql).slice(4)).toEqual([
      `"service" IN ('api', 'web')`,
      `"severity_number" >= 17`,
      `${jr('attributes', `json_get_str("attributes", 'url.path')`)} = '/orders/:id'`,
      `${jr('attributes', `json_get_float("attributes", 'duration_ms')`)} > 250.5`,
      `${jr('attributes', `json_get_bool("attributes", 'retryable')`)} = TRUE`,
      `(${jr('resource', `json_get_str("resource", 'cloud.region')`)} IS NULL OR ${jr('resource', `json_get_str("resource", 'cloud.region')`)} <> 'eu-west-1')`,
      `COALESCE(${jr('attributes', `json_contains("attributes", 'error.type')`)}, FALSE)`,
      `"trace_id" IS NULL`,
      `strpos(lower("body"), 'timed out') > 0`,
      `starts_with("host", 'gw-')`,
      `("env" IS NULL OR "env" NOT IN ('dev'))`,
      `strpos(lower("body"), 'econn') > 0`,
    ])
  })

  it('aggregates: count by, percentiles, error ratio, distinct', () => {
    expect(compileQuery(q({ signal: 'logs', agg: { fn: 'count' }, groupBy: ['service', 'attr.url.path'] }), ctx).sql).toMatch(
      new RegExp(`^SELECT "service" AS "service", ${esc(jr('attributes', `json_as_text("attributes", 'url.path')`))} AS "attr\\.url\\.path", COUNT\\(\\*\\) AS "value"\n[\\s\\S]*\nGROUP BY 1, 2\nORDER BY "value" DESC\nLIMIT 100$`),
    )
    expect(compileQuery(q({ signal: 'spans', agg: { fn: 'p99', field: 'duration_ns' } }), ctx).sql).toMatch(/^SELECT approx_percentile_cont\("duration_ns", 0\.99\) AS "value"\n/)
    expect(compileQuery(q({ signal: 'spans', agg: { fn: 'error_ratio' }, groupBy: ['service'] }), ctx).sql).toContain(`AVG(CASE WHEN "status" = 'ERROR' THEN 1.0 ELSE 0.0 END) AS "value"`)
    expect(compileQuery(q({ signal: 'logs', agg: { fn: 'error_ratio' } }), ctx).sql).toContain(`AVG(CASE WHEN "severity_number" >= 17 THEN 1.0 ELSE 0.0 END)`)
    expect(compileQuery(q({ signal: 'logs', agg: { fn: 'count_distinct', field: 'attr.user.id' } }), ctx).sql).toContain(`approx_distinct(${jr('attributes', `json_as_text("attributes", 'user.id')`)})`)
    expect(compileQuery(q({ signal: 'metrics', agg: { fn: 'avg', field: 'value' }, groupBy: ['host'], orderBy: { field: 'host', dir: 'asc' } }), ctx).sql).toMatch(/AVG\("value"\) AS "value"[\s\S]*ORDER BY "host" ASC/)
  })

  it('every json read in every shape is guarded by the document size', () => {
    const filters: QueryInput['filters'] = [
      { field: 'attr.a', op: 'eq', value: 'x' },
      { field: 'attr.b', op: 'neq', value: 1 },
      { field: 'res.c', op: 'in', value: ['v'] },
      { field: 'attr.d', op: 'not_in', value: ['y'] },
      { field: 'attr.e', op: 'contains', value: 'z' },
      { field: 'attr.f', op: 'starts_with', value: 'w' },
      { field: 'attr.g', op: 'gte', value: 2 },
      { field: 'attr.h', op: 'exists', value: true },
      { field: 'res.i', op: 'exists', value: false },
    ]
    const base = { signal: 'logs' as const, filters }
    const sqls = [
      compileQuery(q({ ...base, orderBy: { field: 'attr.k', dir: 'asc' } }), ctx).sql,
      compileQuery(q({ ...base, agg: { fn: 'p95', field: 'attr.l' }, groupBy: ['attr.m'] }), ctx).sql,
      compileQuery(q({ ...base, agg: { fn: 'count_distinct', field: 'res.n' } }), ctx).sql,
      compileHistogram(q({ ...base, agg: { fn: 'count' }, groupBy: ['attr.o'] }), ctx).sql,
      compileFacet(q(base), 'attr.p', ctx).sql,
    ]
    for (const sql of sqls) {
      const reads = sql.match(/json_(get_\w+|as_text|contains)\(/g) ?? []
      expect(reads.length).toBeGreaterThan(0)
      expect(sql.match(/CASE WHEN octet_length\("(attributes|resource)"\) <= 2000 THEN json_/g)).toHaveLength(reads.length)
    }
  })

  it('metrics columns named like SQL keywords are quoted', () => {
    const { sql } = compileQuery(q({ signal: 'metrics', filters: [{ field: 'type', op: 'eq', value: 'sum' }, { field: 'count', op: 'gt', value: 0 }] }), ctx)
    expect(sql).toContain(`"type" = 'sum'`)
    expect(sql).toContain(`"count" > 0`)
    expect(sql).toMatch(/"value", "count", "sum", "min", "max"/)
  })
})

describe('promoted keys', () => {
  it('attr./res. names of promoted keys become their columns, old and new spellings', () => {
    const parsed = q({
      signal: 'spans',
      filters: [
        { field: 'attr.http.route', op: 'eq', value: '/orders/:id' },
        { field: 'attr.http.method', op: 'in', value: ['GET', 'POST'] },
        { field: 'attr.http.response.status_code', op: 'gte', value: 500 },
        { field: 'res.service.name', op: 'eq', value: 'api' },
        { field: 'res.deployment.environment', op: 'eq', value: 'prod' },
      ],
      agg: { fn: 'count_distinct', field: 'res.host.name' },
      groupBy: ['attr.http.status_code', 'res.service.version'],
      orderBy: { field: 'res.service.version', dir: 'asc' },
    })
    expect(parsed.filters.map((f) => f.field)).toEqual(['http_route', 'http_method', 'http_status', 'service', 'env'])
    expect(parsed.groupBy).toEqual(['http_status', 'service_version'])
    expect(parsed.agg).toEqual({ fn: 'count_distinct', field: 'host' })
    expect(parsed.orderBy).toEqual({ field: 'service_version', dir: 'asc' })
    const { sql } = compileQuery(parsed, ctx)
    expect(sql).toContain(`"http_route" = '/orders/:id'`)
    expect(sql).toContain(`"http_status" >= 500`)
    expect(sql).not.toMatch(/json_get_\w+\("(attributes|resource)", '(http|service|deployment|host)\./)
  })

  it('the column’s type applies: a promoted status code takes a number', () => {
    expect(parse({ signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'attr.http.status_code', op: 'eq', value: '500' }] }).success).toBe(false)
  })

  it('only where the signal has the column, and only from the json column ingest takes it from', () => {
    // metrics have no http_* columns: http.route stays an attribute there
    expect(q({ signal: 'metrics', filters: [{ field: 'attr.http.route', op: 'eq', value: '/x' }] }).filters[0].field).toBe('attr.http.route')
    // http.route is promoted from attributes, not the resource; service.name from the resource, not attributes
    expect(q({ signal: 'logs', filters: [{ field: 'res.http.route', op: 'exists' }] }).filters[0].field).toBe('res.http.route')
    expect(q({ signal: 'logs', filters: [{ field: 'attr.service.name', op: 'exists' }] }).filters[0].field).toBe('attr.service.name')
    // env from attributes is only a fallback, so it may still be in attributes
    expect(q({ signal: 'logs', filters: [{ field: 'attr.deployment.environment.name', op: 'exists' }] }).filters[0].field).toBe('attr.deployment.environment.name')
  })

  it('facets resolve the alias too', () => {
    expect(compileFacet({ signal: 'spans', timeRange: { last: '1h' }, filters: [] }, 'attr.http.route', ctx).sql).toMatch(/^SELECT "http_route" AS "value"/)
  })
})

describe('injection', () => {
  const evil = ["'; DROP TABLE x; --", "a' OR '1'='1", 'back\\slash\\', "it''s", '/* c */ x -- y', 'üñí©ødé ✓ 🚀', '"quoted"', "\\'", 'x y']

  it('string values stay inside one quoted literal', () => {
    for (const v of evil) {
      const { sql } = compileQuery(q({ signal: 'logs', filters: [{ field: 'service', op: 'eq', value: v }, { field: 'attr.k', op: 'contains', value: v }], search: v }), ctx)
      const lit = str(v)
      expect(sql).toContain(`"service" = ${lit}`)
      // removing every well-formed literal leaves no stray quote, comment or semicolon
      const rest = sql.replace(/'(?:[^']|'')*'/g, "''")
      expect(rest).not.toMatch(/--|\/\*|;/)
      expect((rest.match(/'/g) ?? []).length % 2).toBe(0)
    }
    expect(str("a'b")).toBe("'a''b'")
    expect(str('a\\')).toBe("'a\\'")
  })

  it('refuses control characters and NUL', () => {
    expect(parse({ signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'service', op: 'eq', value: 'a\u0000b' }] }).success).toBe(false)
    expect(parse({ signal: 'logs', timeRange: { last: '1h' }, search: 'a\nb' }).success).toBe(false)
    expect(() => str('a\u0000')).toThrow(CompileError)
  })

  it('refuses unknown fields and bad attribute keys', () => {
    const bad = ['project_id', 'nope', 'attributes', 'attr.', "attr.a'b", 'attr.a b', 'attr."x"', 'res.a;b', 'attr.' + 'k'.repeat(200), '__ingest_ts', 'ts; DROP', 'attr.é']
    for (const field of bad) {
      expect(parse({ signal: 'logs', timeRange: { last: '1h' }, filters: [{ field, op: 'exists' }] }).success, field).toBe(false)
      expect(parse({ signal: 'logs', timeRange: { last: '1h' }, agg: { fn: 'count' }, groupBy: [field] }).success, field).toBe(false)
    }
    expect(() => compileFacet({ signal: 'logs', timeRange: { last: '1h' }, filters: [] }, "x' OR 1=1", ctx)).toThrow(CompileError)
  })

  it('refuses values that do not fit the field and op', () => {
    const f = (field: string, op: string, value?: unknown) => parse({ signal: 'logs', timeRange: { last: '1h' }, filters: [{ field, op, value }] }).success
    expect(f('http_status', 'eq', '200')).toBe(false)
    expect(f('http_status', 'contains', 2)).toBe(false)
    expect(f('service', 'gt', 3)).toBe(false)
    expect(f('service', 'in', 'api')).toBe(false)
    expect(f('service', 'eq', ['api'])).toBe(false)
    expect(f('attr.x', 'in', ['a', 1])).toBe(false)
    expect(f('attr.x', 'gt', true)).toBe(false)
    expect(f('ts', 'gt', '2026-11-28')).toBe(false)
    expect(f('ts', 'gt', '2026-11-28T00:00:00Z')).toBe(true)
    expect(f('http_status', 'eq', Infinity)).toBe(false)
    expect(f('service', 'exists', 'yes')).toBe(false)
  })

  it('a bad namespace is refused', () => {
    expect(() => compileQuery(q({ signal: 'logs' }), { ...ctx, namespace: 'x"; --' })).toThrow(CompileError)
  })
})

describe('limits', () => {
  it('the schema caps limit; the compiler caps it again', () => {
    expect(parse({ signal: 'logs', timeRange: { last: '1h' }, limit: 1001 }).success).toBe(false)
    expect(parse({ signal: 'logs', timeRange: { last: '1h' }, limit: 0 }).success).toBe(false)
    const forged = { ...q({ signal: 'logs' }), limit: 1e9 }
    expect(compileQuery(forged, ctx).sql).toMatch(/\nLIMIT 1000$/)
  })

  it('windows: positive, at most 30 days', () => {
    expect(parse({ signal: 'logs', timeRange: { from: NOW, to: NOW } }).success).toBe(false)
    expect(parse({ signal: 'logs', timeRange: { from: 0, to: 31 * 86400_000 } }).success).toBe(false)
    expect(parse({ signal: 'logs', timeRange: { last: '31d' } }).success).toBe(false)
    expect(parse({ signal: 'logs', timeRange: { last: '0m' } }).success).toBe(false)
    expect(parse({ signal: 'logs' }).success).toBe(false)
  })

  it('histogram rows are capped at Basin’s maximum', () => {
    const { sql } = compileHistogram(q({ signal: 'logs', timeRange: { last: '30d' }, agg: { fn: 'count' }, groupBy: ['service'] }), ctx)
    const n = Number(/LIMIT (\d+)$/.exec(sql)![1])
    expect(n).toBeLessThanOrEqual(HARD_LIMIT)
  })
})

describe('histogram', () => {
  it('date_bin with a bucket picked from the window', () => {
    const h = compileHistogram(q({ signal: 'logs', timeRange: { last: '1h' }, agg: { fn: 'count' }, groupBy: ['severity'] }), ctx)
    expect(h.bucketSeconds).toBe(60)
    expect(h.sql).toMatch(/^SELECT date_bin\(INTERVAL '60 seconds', "ts", TIMESTAMP '1970-01-01T00:00:00\.000Z'\) AS "bucket", "severity" AS "severity", COUNT\(\*\) AS "value"\n/)
    expect(h.sql).toMatch(/\nGROUP BY 1, 2\nORDER BY 1\nLIMIT \d+$/)
    expect(pickBucket(15 * 60_000)).toBe(15)
    expect(pickBucket(24 * 3600_000)).toBe(1800)
    expect(pickBucket(7 * 86400_000)).toBe(10800)
    expect(h.topN).toBeNull()
  })

  it('a high-cardinality series gets a top-N pass so the LIMIT never drops buckets', () => {
    const h = compileHistogram(q({ signal: 'spans', timeRange: { last: '1h' }, agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['attr.user.id'], filters: [{ field: 'service', op: 'eq', value: 'api' }] }), ctx)
    expect(h.topN).toBe(TOP_SERIES)
    const [cte, main] = h.sql.split('\n)\n')
    const e = jr('attributes', `json_as_text("attributes", 'user.id')`)
    expect(cte).toMatch(new RegExp(`^WITH "top" AS \\(\nSELECT ${esc(e)} AS "s"\n`))
    expect(cte).toMatch(new RegExp(`ORDER BY COUNT\\(\\*\\) DESC\nLIMIT ${TOP_SERIES}$`))
    // both scans are scoped and filtered the same way
    for (const part of [cte, main]) {
      expect(clauses(part)[0]).toBe(`"project_id" = 'p1'`)
      expect(clauses(part)).toContain(`"service" = 'api'`)
    }
    expect(clauses(cte)).toContain(`${e} IS NOT NULL`)
    expect(main).toContain(`LEFT JOIN "top" ON ${e} = "top"."s"`)
    expect(main).toContain(`"top"."s" AS "attr.user.id", ("top"."s" IS NULL AND ${e} IS NOT NULL) AS "other"`)
    expect(main).toMatch(/\nGROUP BY 1, 2, 3\nORDER BY 1\nLIMIT (\d+)$/)
    // every bucket fits: top N, the other series and the absent one
    const n = Number(/LIMIT (\d+)$/.exec(main)![1])
    expect(n).toBeGreaterThanOrEqual(60 * (TOP_SERIES + 2))
    expect(n).toBeLessThanOrEqual(HARD_LIMIT)
  })

  it('low-cardinality columns stack without the extra scan', () => {
    for (const g of ['severity', 'status', 'kind']) {
      const signal = g === 'severity' ? 'logs' : 'spans'
      const h = compileHistogram(q({ signal, agg: { fn: 'count' }, groupBy: [g] }), ctx)
      expect(h.topN).toBeNull()
      expect(h.sql).not.toContain('WITH')
    }
    expect(compileHistogram(q({ signal: 'logs', agg: { fn: 'count' }, groupBy: ['service'] }), ctx).topN).toBe(TOP_SERIES)
  })
})

describe('monitor series', () => {
  const MIN = 60_000
  const window = { from: NOW - 5 * MIN, to: NOW }
  const range = { from: NOW - 60 * MIN, to: NOW }
  const top = (input: Partial<QueryInput>) => querySchema.parse({ signal: 'spans', timeRange: window, filters: [{ field: 'service', op: 'eq', value: 'api' }], agg: { fn: 'p95', field: 'duration_ns' }, ...input })

  it('ungrouped: one series, buckets of the window starting at the range start', () => {
    const h = compileSeries(top({ limit: 1 }), range, ctx, 5 * MIN)
    expect(h).toMatchObject({ bucketSeconds: 300, topN: null, ...range })
    expect(h.sql).toMatch(/^SELECT date_bin\(INTERVAL '300 seconds', "ts", TIMESTAMP '2026-11-28T11:00:00\.000Z'\) AS "bucket", approx_percentile_cont\(/)
    expect(h.sql).not.toContain('WITH')
    expect(clauses(h.sql)).toContain(`"ts" >= TIMESTAMP '2026-11-28T11:00:00.000Z'`)
    expect(clauses(h.sql)).toContain(`"service" = 'api'`)
    expect(h.sql).toMatch(/\nGROUP BY 1\nORDER BY 1\nLIMIT 12$/)
  })

  it('grouped: the series are the groups the evaluator query returns, null included', () => {
    const t = top({ groupBy: ['http_route'], orderBy: { field: 'value', dir: 'desc' }, limit: 20 })
    const h = compileSeries(t, range, ctx, 5 * MIN)
    expect(h.topN).toBe(20)
    // the evaluator's query, verbatim, is the CTE the groups come from
    expect(h.sql.startsWith(`WITH "measured" AS (\n${compileQuery(t, ctx).sql}\n), "top" AS (\nSELECT "http_route" AS "s" FROM "measured"\n)\n`)).toBe(true)
    const main = h.sql.slice(h.sql.lastIndexOf('\n)\n') + 3)
    expect(main).toContain(`JOIN "top" ON "http_route" IS NOT DISTINCT FROM "top"."s"`)
    expect(main).toContain(`"top"."s" AS "http_route"`)
    expect(clauses(main)).toContain(`"ts" >= TIMESTAMP '2026-11-28T11:00:00.000Z'`)
    expect(clauses(main)).toContain(`"service" = 'api'`)
    expect(main).toMatch(/\nGROUP BY 1, 2\nORDER BY 1\nLIMIT 240$/)
  })

  it('needs an agg, one group and whole seconds', () => {
    expect(() => compileSeries(querySchema.parse({ signal: 'logs', timeRange: window }), range, ctx, MIN)).toThrow(CompileError)
    expect(() => compileSeries(top({ groupBy: ['service', 'http_route'] }), range, ctx, MIN)).toThrow(CompileError)
    expect(() => compileSeries(top({}), range, ctx, 1500)).toThrow(CompileError)
  })
})

describe('trace and services', () => {
  it('trace: by id within ± the window around the hint, oldest first', () => {
    const id = '5b8efff798038103d269b633813fc60c'
    const { sql, from, to } = compileTrace(id, NOW - 86400_000, ctx)
    expect([from, to]).toEqual([NOW - 86400_000 - TRACE_WINDOW_MS, NOW - 86400_000 + TRACE_WINDOW_MS])
    expect(clauses(sql)).toContain(`"trace_id" = '${id}'`)
    expect(clauses(sql)[0]).toBe(`"project_id" = 'p1'`)
    expect(sql).toMatch(new RegExp(`ORDER BY "ts" ASC\\nLIMIT ${TRACE_LIMIT}$`))
    expect(() => compileTrace("x' OR 1=1 --", NOW, ctx)).toThrow(CompileError)
  })

  it('trace: with the root span\'s duration, from 2 min before the root to 5 min past its end', () => {
    const id = '5b8efff798038103d269b633813fc60c'
    const root = NOW - 86400_000
    const { from, to } = compileTrace(id, root, ctx, 1234.5)
    expect([from, to]).toEqual([root - TRACE_ROOT_PAD.beforeMs, Math.ceil(root + 1234.5 + TRACE_ROOT_PAD.afterMs)])
    // capped just past now, like the hint window
    expect(compileTrace(id, NOW - 1000, ctx, 0).to).toBe(NOW + 60_000)
    expect(() => compileTrace(id, root, ctx, -1)).toThrow(CompileError)
    expect(() => compileTrace(id, root, ctx, TRACE_ROOT_MAX_MS + 1)).toThrow(CompileError)
  })

  it('trace errors: which of the given traces have an ERROR span, scoped, past the window by the pad', () => {
    const a = '5b8efff798038103d269b633813fc60c'
    const b = '0af7651916cd43dd8448eb211c80319c'
    const { sql, from, to } = compileTraceErrors([a, b, a], { from: NOW - 3600_000, to: NOW - 600_000 }, ctx)
    expect([from, to]).toEqual([NOW - 3600_000, NOW - 600_000 + TRACE_ERRORS_PAD_MS])
    const w = clauses(sql)
    expect(w[0]).toBe(`"project_id" = 'p1'`)
    expect(w).toContain(`"status" = 'ERROR'`)
    expect(w).toContain(`"trace_id" IN ('${a}', '${b}')`)
    expect(sql).toMatch(/^SELECT "trace_id"\nFROM "houston"\."spans_v1"\n/)
    expect(sql).toMatch(/\nGROUP BY 1\nLIMIT 2$/)
  })

  it('trace errors: refuses bad, empty or too many ids', () => {
    const r = { from: NOW - 3600_000, to: NOW }
    expect(() => compileTraceErrors([], r, ctx)).toThrow(CompileError)
    expect(() => compileTraceErrors(["x' OR 1=1 --"], r, ctx)).toThrow(CompileError)
    expect(() => compileTraceErrors(['5B8EFFF798038103D269B633813FC60C'], r, ctx)).toThrow(CompileError)
    const many = Array.from({ length: TRACE_ERRORS_MAX + 1 }, (_, i) => i.toString(16).padStart(32, '0'))
    expect(() => compileTraceErrors(many, r, ctx)).toThrow(CompileError)
    expect(() => compileTraceErrors(many.slice(1), r, ctx)).not.toThrow()
  })

  it('services: spans and logs per service, scoped', () => {
    const s = compileServices({ from: NOW - 3600_000, to: NOW }, ctx)
    expect(s.spans).toContain('FROM "houston"."spans_v1"')
    expect(s.spans).toContain('approx_percentile_cont("duration_ns", 0.95)')
    expect(s.logs).toContain('FROM "houston"."logs_v1"')
    for (const sql of [s.spans, s.logs]) expect(clauses(sql)[0]).toBe(`"project_id" = 'p1'`)
  })

  it('event names: named log records only, scoped and capped', () => {
    const { sql } = compileEvents({ from: NOW - 3600_000, to: NOW }, ctx)
    expect(sql).toContain('FROM "houston"."logs_v1"')
    const c = clauses(sql)
    expect(c[0]).toBe(`"project_id" = 'p1'`)
    for (const bound of ['"ts" >= ', '"ts" < ', '"__ingest_ts" >= ']) expect(c.some((x) => x.startsWith(bound)), bound).toBe(true)
    expect(c.at(-1)).toMatch(/^"event_name" IS NOT NULL/)
    expect(sql).toMatch(/LIMIT 200$/)
  })

  it('facet: top values, nulls left out', () => {
    const { sql } = compileFacet({ signal: 'spans', timeRange: { last: '1h' }, filters: [] }, 'attr.db.system.name', ctx)
    const e = jr('attributes', `json_as_text("attributes", 'db.system.name')`)
    expect(sql.startsWith(`SELECT ${e} AS "value", COUNT(*) AS "count"\nFROM "houston"."spans_v1"\n`)).toBe(true)
    expect(sql).toContain(`AND ${e} IS NOT NULL`)
    expect(sql).toMatch(/GROUP BY 1\nORDER BY 2 DESC\nLIMIT 20$/)
  })
})

// Parity with the tail's matcher (shared/query/match.ts): the compiled conditions run on SQLite, which has the same
// three-valued logic, with Basin's functions modelled on what Basin SQL returns (scripts/match-parity.ts checks the
// fixtures against Basin itself). Timestamps become fixed-width text, which orders like the instants.
describe('parity fixtures on SQL', () => {
  const nodeMod = (m: string) => import(m)
  type Db = { function(name: string, fn: (...a: unknown[]) => unknown): void; prepare(sql: string): { get(...a: unknown[]): unknown } }
  const db = (async () => {
    const { DatabaseSync } = (await nodeMod('node:sqlite')) as { DatabaseSync: new (p: string) => Db }
    const d = new DatabaseSync(':memory:')
    const get = (doc: unknown, key: unknown) => {
      if (typeof doc !== 'string') return undefined
      const o = JSON.parse(doc)
      return o && typeof o === 'object' && !Array.isArray(o) && Object.hasOwn(o, key as string) ? o[key as string] : undefined
    }
    d.function('json_get_str', (doc, k) => (typeof get(doc, k) === 'string' ? get(doc, k) : null))
    d.function('json_get_float', (doc, k) => {
      const v = get(doc, k)
      if (typeof v === 'number') return v
      if (typeof v === 'string' && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v)) return Number(v)
      return typeof v === 'string' && /^[+-]?inf(inity)?$/i.test(v) ? (v.startsWith('-') ? -Infinity : Infinity) : null
    })
    d.function('json_get_bool', (doc, k) => {
      const v = get(doc, k)
      return v === true || v === 'true' ? 1 : v === false || v === 'false' ? 0 : null
    })
    // a key with a null value is there; a missing document is false, not null (as in Basin)
    d.function('json_contains', (doc, k) => (get(doc, k) !== undefined ? 1 : 0))
    d.function('lower', (s) => (typeof s === 'string' ? s.toLowerCase() : null))
    d.function('strpos', (s, n) => (typeof s === 'string' && typeof n === 'string' ? s.indexOf(n) + 1 : null))
    d.function('starts_with', (s, p) => (typeof s === 'string' && typeof p === 'string' ? (s.startsWith(p) ? 1 : 0) : null))
    return d
  })()
  const fixed = (t: string) => t.replace(/^(.{19})(?:\.(\d+))?Z$/, (_, a, f = '') => `${a}.${f.padEnd(9, '0')}Z`)

  async function evaluate(f: MatchFixture): Promise<boolean> {
    const query = q({ signal: f.signal, filters: f.filters ?? [], ...(f.search !== undefined && { search: f.search }) })
    const cond = filterClauses(query)
      .map((c) => `(${c.replace(/TIMESTAMP '([^']*)'/g, (_, t) => `'${fixed(t)}'`)})`)
      .join(' AND ') || 'TRUE'
    const cols = [...Object.keys(COLUMNS[f.signal]), ...JSON_COLUMNS[f.signal]]
    const args = cols.map((c) => {
      const v = f.row[c]
      if (v === undefined || v === null) return null
      if (JSON_COLUMNS[f.signal].includes(c)) return JSON.stringify(v)
      if (typeof v === 'boolean') return v ? 1 : 0
      return c === 'ts' ? fixed(String(v)) : v
    })
    const sql = `SELECT COALESCE(${cond}, FALSE) AS m FROM (SELECT ${cols.map((c) => `? AS "${c}"`).join(', ')})`
    return ((await db).prepare(sql).get(...args) as { m: number }).m === 1
  }

  for (const f of FIXTURES.filter((f) => !f.noSqlite)) it(f.name, async () => expect(await evaluate(f)).toBe(f.match))
})
