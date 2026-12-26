// Basin SQL for the pages that judge a project's work rather than list it: its database statements, its model calls. Built
// from compile.ts's helpers. Every table reference is a CTE or a FROM of its own with all three bounds (`from`), so a join
// never reads an unbounded side; insights.test.ts checks each one. Over several projects (`?project=*`) nothing of one
// project meets another's: groups, windows and joins on a trace all go by project_id too.
import { SLOW_NS } from '../../../shared/db-insights.ts' // .ts: scripts/explain.ts loads this under node
import { CALL_OPS, MAYBE_OPS } from '../../../shared/llm-usage.ts'
import { NOT_SQL_SYSTEMS, QUERY_HASH, SQL_TEXT_KEYS } from '../../../shared/sql-keys.ts'
import { errorSql, guardJson, ident, JSON_GET_MAX_BYTES, limit, pickBucket, scopeProjects, str, table, ts, HARD_LIMIT, type ProjectsCtx } from './compile.ts'

/** A trace's entry span may start this long before the window its statements are in. */
export const ENTRY_LEAD_MS = 5 * 60_000
/** Groups Basin returns per query, by total time. Spans stored before the hash can split one statement over several. */
export const MAX_GROUPS = 1000
/** Statement and path pairs, by total time. */
export const MAX_CALLER_ROWS = 5000
/** The same over several projects, where groups are picked by more than their total time (`place`). */
export const MAX_GROUPS_ALL = 3000

/** `repeats` null: over several projects `statements` has it (`REPEATS`), since it picks its groups by that as well. */
export type DbQueries = { statements: string; repeats: string | null; callers: string; totals: string; series: string; bucketSeconds: number }

const attrs = ident('attributes')
const read = (fn: 'json_get_str' | 'json_get_float', key: string) => guardJson(attrs, `${fn}(${attrs}, ${str(key)})`)
const first = (...keys: string[]) => `COALESCE(${keys.map((k) => `NULLIF(${read('json_get_str', k)}, '')`).join(', ')})`

const SYSTEM = first('db.system.name', 'db.system')
const TEXT = first(...SQL_TEXT_KEYS)
const HASH = first(QUERY_HASH)
const NAME = `COALESCE(${ident('name')}, '')`

const UNREADABLE = `octet_length(${attrs}) > ${JSON_GET_MAX_BYTES}`
/** First words of a span named after its statement. DELETE is an HTTP method too, hence the http_method check. */
const VERBS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'WITH', 'REPLACE', 'UPSERT', 'TRUNCATE', 'COPY', 'CALL']
/** A statement: a database span that isn't a `transaction` (it holds its statements), or an unreadable one named like one. */
const IS_STATEMENT =
  `((${SYSTEM} IS NOT NULL AND ${NAME} <> 'transaction')` +
  ` OR (${UNREADABLE} AND ${ident('kind')} = 'CLIENT' AND ${ident('http_method')} IS NULL AND upper(split_part(${NAME}, ' ', 1)) IN (${VERBS.map(str).join(', ')})))`

/** Which statement, as a short text: `h:<hash>`, `t:<md5 of the raw text>` (stored before the hash) or `n:<span name>`. */
const KEY =
  `CASE WHEN ${HASH} IS NOT NULL THEN concat('h:', ${HASH})` +
  ` WHEN ${TEXT} IS NOT NULL AND lower(COALESCE(${SYSTEM}, '')) NOT IN (${NOT_SQL_SYSTEMS.map(str).join(', ')}) THEN concat('t:', md5(${TEXT}))` +
  ` ELSE concat('n:', ${NAME}) END`

/** The table with its bounds: the only way this file reads one. */
const from = (ctx: ProjectsCtx, w: { from: number; to: number }, extra: string[]) => `FROM ${table('spans', ctx.namespace)}\nWHERE ${[...scopeProjects(ctx, w.from, w.to), ...extra].join('\n  AND ')}`

const col = (sql: string, as: string) => `${sql} AS ${ident(as)}`
const D = ident('duration_ns')
const K = ident('k')
const BAD = `CASE WHEN ${errorSql('spans')} THEN 1 ELSE 0 END`
const sumIf = (when: string, value = '1') => `SUM(CASE WHEN ${when} THEN ${value} ELSE 0 END)`
/** `<trace id> <span id> <ts>Z` in one text, so a pick can't mix two spans. */
const REF = `concat(${ident('trace_id')}, ' ', ${ident('span_id')}, ' ', CAST(${ident('ts')} AS VARCHAR), 'Z')`
const lastBy = (value: string, order: string) => `last_value(${value} ORDER BY ${order})`

const PROJECT = ident('project_id')
/** What a query over several projects groups by, partitions by and selects first; nothing for one, whose rows are all its own. */
const perProject = (ctx: ProjectsCtx) => (ctx.projectIds.length > 1 ? [PROJECT] : [])
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1).join(', ')
/** An entry span or a statement's own trace: the same id in two projects is two traces. */
const sameTrace = (ctx: ProjectsCtx, a: string, b: string) => [...perProject(ctx), ident('trace_id')].map((c) => `${ident(a)}.${c} = ${ident(b)}.${c}`).join(' AND ')
/**
 * A group's place in what a query over several projects keeps: its best rank by any of `signals`, in its project or among
 * all of them. So a LIMIT keeps the first few of every project and the true first ones by each signal, however busy
 * one project is and however rarely a slow statement runs. `within`: columns the ranks start again for.
 */
const place = (signals: readonly string[], within: string[] = []) =>
  `least(${[[PROJECT, ...within], within].flatMap((by) => signals.map((x) => `ROW_NUMBER() OVER (${by.length ? `PARTITION BY ${by.join(', ')} ` : ''}ORDER BY ${x} DESC NULLS LAST)`)).join(', ')})`

/**
 * What each trace is for, as the CTE `entry` (trace_id, path): its root, else its first SERVER or CONSUMER span. A
 * CLIENT root (a browser's fetch) says less than the server it called, so it comes last. A name that is only the method
 * gets the route.
 */
function entry(range: { from: number; to: number }, ctx: ProjectsCtx): string {
  const root = `${ident('parent_span_id')} IS NULL`
  const rank = `CASE WHEN ${root} AND ${ident('kind')} NOT IN ('CLIENT', 'PRODUCER') THEN 0 WHEN ${ident('kind')} IN ('SERVER', 'CONSUMER') THEN 1 ELSE 2 END`
  const route = ident('http_route')
  const path = `CASE WHEN COALESCE(${route}, '') = '' OR strpos(${NAME}, ${route}) > 0 THEN ${NAME} ELSE concat(${NAME}, ' ', ${route}) END`
  return `${ident('entry')} AS (
SELECT ${[...perProject(ctx), ident('trace_id')].join(', ')}, ${col(`first_value(${path} ORDER BY ${rank}, ${ident('ts')}, ${ident('span_id')})`, 'path')}
${from(ctx, { from: range.from - ENTRY_LEAD_MS, to: range.to }, [
    `${ident('trace_id')} IS NOT NULL`,
    // not a call made outside any request: it isn't its own caller
    `(${ident('kind')} IN ('SERVER', 'CONSUMER') OR (${root} AND (${ident('kind')} <> 'CLIENT' OR ${ident('http_method')} IS NOT NULL)))`,
  ])}
GROUP BY ${upTo(perProject(ctx).length + 1)}
)`
}

/** The `repeats` query's columns, as `statements` has them over several projects. */
export const REPEATS = { traces: 'pt_traces', calls: 'pt_calls', p95: 'pt_p95', max: 'pt_max', worst: 'pt_worst' } as const
/** What the lists sort by and the candidates' rules read (shared/db-insights.ts), as columns of `statements`. */
const DB_SIGNALS = [
  ...['total_ns', 'p95_ns', 'max_ns', 'p50_ns', 'calls', 'errors', 'error_ns', 'slow_over_ns', 'slow_first_over_ns', REPEATS.p95].map(ident),
  `${ident('rows_sum')} / NULLIF(${ident('rows_calls')}, 0)`,
]

/**
 * The projects' database statements in [from, to), as five queries to run together: per statement, repeats per trace,
 * statement by the path that ran it, the totals of everything, and the load per bucket. The first three keep the
 * MAX_GROUPS (MAX_CALLER_ROWS) with the most time, the totals and the series leave nothing out. Over several projects
 * a statement is one per project, `statements` keeps MAX_GROUPS_ALL by `place` and says how many each project has
 * (`groups`), and the totals are per project (project_id) and of all of them (null).
 */
export function compileDbQueries(range: { from: number; to: number }, ctx: ProjectsCtx): DbQueries {
  const each = perProject(ctx)
  const many = each.length > 0
  const inTrace = [...each, ident('trace_id')].join(', ')
  // how often a statement ran in its trace, on every row of it, and which of them this one is
  const ofTrace = `PARTITION BY ${inTrace}, ${KEY}`
  const traced = (sql: string) => `CASE WHEN ${ident('trace_id')} IS NOT NULL THEN ${sql} END`
  const once = `CASE WHEN ${ident('turn')} = 1 THEN ${ident('same')} END`
  const bucketSeconds = pickBucket(range.to - range.from)
  const src = from(ctx, range, [IS_STATEMENT])
  const s = (c: string) => `${ident('s')}.${ident(c)}`
  const e = (c: string) => `${ident('entry')}.${ident(c)}`

  // position in the trace among its statements in the window; a trace already under way counts from the window's start
  const slow = `${D} >= ${SLOW_NS}`
  const slowFirst = `${slow} AND ${ident('nth')} = 1 AND ${ident('of')} > 1 AND ${ident('trace_id')} IS NOT NULL`
  const rows = ident('rows')
  const bad = ident('bad')
  const statements = `WITH ${ident('s')} AS (
SELECT ${[
    ...each,
    col(KEY, 'k'),
    ...['ts', 'trace_id', 'span_id', 'service', 'name', 'duration_ns'].map(ident),
    col(BAD, 'bad'),
    col(read('json_get_float', 'db.response.returned_rows'), 'rows'),
    col(SYSTEM, 'system'),
    col(first('db.query.summary'), 'summary'),
    col(first('db.operation.name', 'db.operation'), 'operation'),
    col(first('db.collection.name', 'db.sql.table'), 'tbl'),
    col(TEXT, 'text'),
    col(`ROW_NUMBER() OVER (PARTITION BY ${inTrace} ORDER BY ${ident('ts')}, ${ident('span_id')})`, 'nth'),
    col(`COUNT(*) OVER (PARTITION BY ${inTrace})`, 'of'),
    ...(many ? [col(traced(`COUNT(*) OVER (${ofTrace})`), 'same'), col(traced(`ROW_NUMBER() OVER (${ofTrace} ORDER BY ${ident('ts')}, ${ident('span_id')})`), 'turn')] : []),
  ].join(',\n  ')}
${src}
)${many ? `, ${ident('grouped')} AS (` : ''}
SELECT ${[
    ...each,
    K,
    col('COUNT(*)', 'calls'),
    col(`SUM(${D})`, 'total_ns'),
    col(`approx_percentile_cont(${D}, 0.5)`, 'p50_ns'),
    col(`approx_percentile_cont(${D}, 0.95)`, 'p95_ns'),
    col(`MAX(${D})`, 'max_ns'),
    col(`SUM(${bad})`, 'errors'),
    col(sumIf(`${bad} = 1`, D), 'error_ns'),
    col(`COUNT(${rows})`, 'rows_calls'),
    col(`SUM(${rows})`, 'rows_sum'),
    col(`MAX(${rows})`, 'rows_max'),
    col(sumIf(slow), 'slow_calls'),
    col(sumIf(slow, `${D} - ${SLOW_NS}`), 'slow_over_ns'),
    col(sumIf(slowFirst), 'slow_first'),
    col(sumIf(slowFirst, `${D} - ${SLOW_NS}`), 'slow_first_over_ns'),
    col(sumIf(`${slow} AND ${ident('of')} = 1`), 'slow_alone'),
    col(lastBy(REF, D), 'slowest'),
    col(lastBy(REF, `CASE WHEN ${bad} = 1 THEN ${D} ELSE -1 END`), 'error_ref'),
    col(lastBy(REF, `COALESCE(${rows}, -1)`), 'rows_ref'),
    col(lastBy(REF, `CASE WHEN ${slowFirst} THEN ${D} ELSE -1 END`), 'slow_first_ref'),
    ...['name', 'system', 'summary', 'operation', 'tbl', 'text'].map((c) => col(`MAX(${ident(c)})`, c)),
    col(`array_agg(DISTINCT ${ident('service')})`, 'services'),
    ...(many
      ? [
          col(`COUNT(${once})`, REPEATS.traces),
          col(`COUNT(${ident('same')})`, REPEATS.calls),
          col(`approx_percentile_cont(${once}, 0.95)`, REPEATS.p95),
          col(`MAX(${ident('same')})`, REPEATS.max),
          col(lastBy(`concat(${ident('trace_id')}, ' ', CAST(${ident('ts')} AS VARCHAR), 'Z')`, `COALESCE(${once}, -1)`), REPEATS.worst),
        ]
      : []),
  ].join(',\n  ')}
FROM ${ident('s')}
GROUP BY ${upTo(each.length + 1)}
${
  many
    ? `)
SELECT *, ${col(`COUNT(*) OVER (PARTITION BY ${PROJECT})`, 'groups')}, ${col(place(DB_SIGNALS), 'place')}
FROM ${ident('grouped')}
ORDER BY ${ident('place')}, ${ident('total_ns')} DESC
${limit(MAX_GROUPS_ALL, HARD_LIMIT)}`
    : `ORDER BY ${ident('total_ns')} DESC
${limit(MAX_GROUPS, MAX_GROUPS)}`
}`

  const repeats = many ? null : `WITH ${ident('per_trace')} AS (
SELECT ${col(KEY, 'k')}, ${ident('trace_id')}, ${col('COUNT(*)', 'n')}, ${col(`SUM(${D})`, 'total')}, ${col(`MIN(${ident('ts')})`, 'ts')}
${from(ctx, range, [IS_STATEMENT, `${ident('trace_id')} IS NOT NULL`])}
GROUP BY 1, 2
)
SELECT ${K}, ${col('COUNT(*)', 'traces')}, ${col(`SUM(${ident('n')})`, 'calls')}, ${col(`approx_percentile_cont(${ident('n')}, 0.95)`, 'p95')}, ${col(`MAX(${ident('n')})`, 'max')}, ${col(`SUM(${ident('total')})`, 'total_ns')}, ${col(lastBy(`concat(${ident('trace_id')}, ' ', CAST(${ident('ts')} AS VARCHAR), 'Z')`, ident('n')), 'worst')}
FROM ${ident('per_trace')}
GROUP BY 1
ORDER BY ${ident('total_ns')} DESC
${limit(MAX_GROUPS, MAX_GROUPS)}`

  const callers = `WITH ${entry(range, ctx)}, ${ident('s')} AS (
SELECT ${[...each, col(KEY, 'k')].join(', ')}, ${ident('trace_id')}, ${D}
${src}
)${many ? `, ${ident('grouped')} AS (` : ''}
SELECT ${[...each.map(() => col(s('project_id'), 'project_id')), col(s('k'), 'k')].join(', ')}, ${col(e('path'), 'path')}, ${col('COUNT(*)', 'calls')}, ${col(`SUM(${s('duration_ns')})`, 'total_ns')}
FROM ${ident('s')}
LEFT JOIN ${ident('entry')} ON ${sameTrace(ctx, 's', 'entry')}
GROUP BY ${upTo(each.length + 2)}
${
  // each statement's first caller, then each one's second…: a rare statement has its own among those kept
  many
    ? `)
SELECT *, ${col(`ROW_NUMBER() OVER (PARTITION BY ${PROJECT}, ${K} ORDER BY ${ident('total_ns')} DESC)`, 'place')}
FROM ${ident('grouped')}
ORDER BY ${ident('place')}, ${ident('total_ns')} DESC
${limit(HARD_LIMIT, HARD_LIMIT)}`
    : `ORDER BY ${ident('total_ns')} DESC
${limit(MAX_CALLER_ROWS, HARD_LIMIT)}`
}`

  const totals = `SELECT ${[
    ...each,
    col('COUNT(*)', 'calls'),
    col(`SUM(${D})`, 'total_ns'),
    col(`approx_percentile_cont(${D}, 0.95)`, 'p95_ns'),
    col(`SUM(${BAD})`, 'errors'),
    col(`approx_distinct(${ident('trace_id')})`, 'traces'),
    col(`approx_distinct(${KEY})`, 'statements'),
    col(sumIf(UNREADABLE), 'unreadable'),
  ].join(', ')}
${src}
${
  many
    ? `GROUP BY GROUPING SETS ((${PROJECT}), ())
ORDER BY GROUPING(${PROJECT}) DESC, ${ident('total_ns')} DESC
${limit(ctx.projectIds.length + 1, HARD_LIMIT)}`
    : limit(1)
}`

  const series = `SELECT ${col(`date_bin(INTERVAL '${bucketSeconds} seconds', ${ident('ts')}, ${ts(0)})`, 'bucket')}, ${col('COUNT(*)', 'calls')}, ${col(`SUM(${D})`, 'total_ns')}, ${col(`SUM(${BAD})`, 'errors')}
${src}
GROUP BY 1
ORDER BY 1
${limit(Math.ceil((range.to - range.from) / 1000 / bucketSeconds) + 1, HARD_LIMIT)}`

  return { statements, repeats, callers, totals, series, bucketSeconds }
}

// --- model calls ---

const OP = first('gen_ai.operation.name')
const PROVIDER = first('gen_ai.provider.name', 'gen_ai.system')
const REQUEST_MODEL = first('gen_ai.request.model')
const RESPONSE_MODEL = first('gen_ai.response.model')
const list = (xs: string[]) => xs.map(str).join(', ')
const IS_CALL = `(${OP} IN (${list(CALL_OPS)}) OR (${REQUEST_MODEL} IS NOT NULL AND COALESCE(${OP}, ${str(MAYBE_OPS[0])}) IN (${list(MAYBE_OPS)})))`
/** Named `<operation> <model>`, as the conventions have it. */
const LOOKS_LIKE_CALL = `${UNREADABLE} AND ${ident('kind')} IN ('CLIENT', 'INTERNAL') AND strpos(${NAME}, ' ') > 0 AND split_part(${NAME}, ' ', 1) IN (${list([...CALL_OPS, ...MAYBE_OPS])})`

/** Current name first, then the older ones. A negative count is no count. */
const tokens = (...keys: string[]) => `COALESCE(${keys.map((k) => read('json_get_float', k)).map((v) => `CASE WHEN ${v} >= 0 THEN ${v} END`).join(', ')})`
const TOKENS = {
  input: tokens('gen_ai.usage.input_tokens', 'gen_ai.usage.prompt_tokens'),
  output: tokens('gen_ai.usage.output_tokens', 'gen_ai.usage.completion_tokens'),
  cache_read: tokens('gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.cache_read_input_tokens'),
  cache_write: tokens('gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_creation_input_tokens'),
}
/** splitTokens (otel/src/pricing.ts) for one row: the input tokens that aren't cached ones. insights.test.ts holds them together. */
export const uncachedSql = (input: string, read: string, write: string) => {
  const [i, cached] = [`COALESCE(${input}, 0)`, `(COALESCE(${read}, 0) + COALESCE(${write}, 0))`]
  return `CASE WHEN ${i} >= ${cached} THEN ${i} - ${cached} ELSE ${i} END`
}

/** Finish reasons that mean the token limit cut the reply; senders give one, or a list (which reads as its JSON). */
const CUT_REASONS = ['length', 'max_tokens', 'max_output_tokens', 'model_length']
const FINISH = `lower(${guardJson(attrs, `json_as_text(${attrs}, 'gen_ai.response.finish_reasons')`)})`
export const truncatedSql = (reasons: string) => `(${reasons} IN (${list(CUT_REASONS)}) OR ${CUT_REASONS.map((r) => `strpos(${reasons}, ${str(`"${r}"`)}) > 0`).join(' OR ')})`

/** What a call is grouped by. `billed`: the model that answered, whose price counts, else the one asked for. */
const LLM_COLS = ['project_id', 'provider', 'model', 'billed', 'operation', 'path', 'service', 'agent'] as const
type LlmCol = (typeof LLM_COLS)[number]
/** A model is one over every project; a path or a service is its project's own. `projectModel`: a model's calls by project. */
const LLM_LISTS = {
  total: [],
  model: ['provider', 'model'],
  project: ['project_id'],
  projectModel: ['project_id', 'provider', 'model'],
  path: ['project_id', 'path'],
  service: ['project_id', 'service'],
  row: ['project_id', 'provider', 'model', 'operation', 'path', 'service', 'agent'],
} satisfies Record<string, LlmCol[]>
export type LlmList = keyof typeof LLM_LISTS
const PRICED_BY: LlmCol[] = ['provider', 'model', 'billed']
/** The GROUPING() of a set: a bit per column, the first the highest, set for those it leaves out. */
const maskOf = (cols: readonly LlmCol[], all: readonly LlmCol[]) => all.reduce((m, c) => m * 2 + (cols.includes(c) ? 0 : 1), 0)
/**
 * Every list needs its own groups (percentiles don't add up) and the same split by what sets the price, `cost`. The
 * total's split is also the models', and a project's its models': `cost` rows of the one serve both. For one project
 * there is no project_id to tell apart, and neither of the lists by project.
 */
function llmSets(many: boolean) {
  const all = LLM_COLS.filter((c) => many || c !== 'project_id')
  const lists = (Object.keys(LLM_LISTS) as LlmList[]).filter((of) => many || (of !== 'project' && of !== 'projectModel'))
  const sets = lists.flatMap((of) => {
    const cols = (LLM_LISTS[of] as LlmCol[]).filter((c) => all.includes(c))
    return [{ of, cost: false, cols }, ...(of === 'model' || of === 'projectModel' ? [] : [{ of, cost: true, cols: all.filter((c) => cols.includes(c) || PRICED_BY.includes(c)) }])]
  })
  return { all, sets, byMask: new Map(sets.map((x) => [maskOf(x.cols, all), x])) }
}
const LLM = { one: llmSets(false), many: llmSets(true) }
/** Which list a row of the `usage` query belongs to, and whether it is a group of it or a part to price. `many`: the query was over several projects. */
export const llmSetOf = (g: unknown, many = false): { of: LlmList; cost: boolean } | undefined => LLM[many ? 'many' : 'one'].byMask.get(Number(g))

/** What the lists sort by (shared/llm-usage.ts), as columns of `usage`; for the cost, which SQL doesn't know, its tokens. */
const LLM_SIGNALS = [
  ...['total_ns', 'p95_ns', 'max_ns', 'p50_ns', 'calls', 'errors', 'truncated', 'output_tokens', 'cache_read_tokens'].map(ident),
  ['uncached', 'output', 'cache_read', 'cache_write'].map((t) => ident(`${t}_tokens`)).join(' + '),
]

export type LlmQueries = { usage: string; series: string; unreadable: string; bucketSeconds: number }

/**
 * The projects' model calls in [from, to), as three queries to run together: `usage` has every grouping at once (llmSetOf
 * tells them apart), the ones with few groups first so that the LIMIT only ever cuts the finest. Over several projects
 * it cuts by `place`, and says how many groups of its set the project has (`groups`).
 */
export function compileLlmUsage(range: { from: number; to: number }, ctx: ProjectsCtx): LlmQueries {
  const each = perProject(ctx)
  const many = each.length > 0
  const { all, sets } = LLM[many ? 'many' : 'one']
  const bucketSeconds = pickBucket(range.to - range.from)
  const c = (name: string) => `${ident('c')}.${ident(name)}`
  const inner = (name: string) => `${ident('inner')}.${ident(name)}`
  // Two instrumentations can each record one call, a span inside the other: the inner one counts. Only when both name
  // the same model, since a rerank can hold an embedding call that costs as well.
  const calls = `${ident('c')} AS (
SELECT ${[
    ...each,
    ...['ts', 'trace_id', 'span_id', 'parent_span_id', 'service', 'duration_ns'].map(ident),
    col(BAD, 'bad'),
    col(PROVIDER, 'provider'),
    col(`COALESCE(${REQUEST_MODEL}, ${RESPONSE_MODEL})`, 'model'),
    col(`COALESCE(${RESPONSE_MODEL}, ${REQUEST_MODEL})`, 'billed'),
    col(OP, 'operation'),
    col(first('gen_ai.agent.name'), 'agent'),
    col(FINISH, 'finish'),
    ...Object.entries(TOKENS).map(([as, sql]) => col(sql, as)),
  ].join(',\n  ')}
${from(ctx, range, [IS_CALL])}
), ${ident('inner')} AS (
SELECT DISTINCT ${[...each, col(ident('trace_id'), 'trace_id')].join(', ')}, ${col(ident('parent_span_id'), 'parent_span_id')}, ${col(`COALESCE(${ident('model')}, '')`, 'model')}
FROM ${ident('c')}
WHERE ${ident('trace_id')} IS NOT NULL AND ${ident('parent_span_id')} IS NOT NULL
), ${ident('calls')} AS (
SELECT ${ident('c')}.*, ${col(uncachedSql(c('input'), c('cache_read'), c('cache_write')), 'uncached')}, ${col(`CASE WHEN COALESCE(${['input', 'output', 'cache_read', 'cache_write'].map(c).join(', ')}) IS NULL THEN 0 ELSE 1 END`, 'used')}
FROM ${ident('c')}
LEFT JOIN ${ident('inner')} ON ${sameTrace(ctx, 'inner', 'c')} AND ${inner('parent_span_id')} = ${c('span_id')} AND ${inner('model')} = COALESCE(${c('model')}, '')
WHERE ${inner('trace_id')} IS NULL
)`
  const sums = [
    col('COUNT(*)', 'calls'),
    col(`SUM(${ident('bad')})`, 'errors'),
    col(`SUM(${ident('used')})`, 'used_calls'),
    col(`SUM(${D})`, 'total_ns'),
    ...['uncached', 'output', 'cache_read', 'cache_write'].map((t) => col(`SUM(${ident(t)})`, `${t}_tokens`)),
  ]

  const usage = `WITH ${entry(range, ctx)}, ${calls}, ${ident('s')} AS (
SELECT ${ident('calls')}.*, ${col(`${ident('entry')}.${ident('path')}`, 'path')}
FROM ${ident('calls')}
LEFT JOIN ${ident('entry')} ON ${sameTrace(ctx, 'calls', 'entry')}
)${many ? `, ${ident('grouped')} AS (` : ''}
SELECT ${[
    col(`GROUPING(${all.map(ident).join(', ')})`, 'g'),
    ...(many ? [col(`GROUPING(${ident('agent')})`, 'coarse')] : []),
    ...all.map(ident),
    ...sums,
    col(sumIf(truncatedSql(ident('finish'))), 'truncated'),
    col(`approx_distinct(${ident('trace_id')})`, 'traces'),
    col(`approx_percentile_cont(${D}, 0.5)`, 'p50_ns'),
    col(`approx_percentile_cont(${D}, 0.95)`, 'p95_ns'),
    col(`MAX(${D})`, 'max_ns'),
    col(lastBy(REF, D), 'slowest'),
  ].join(',\n  ')}
FROM ${ident('s')}
GROUP BY GROUPING SETS (${sets.map((x) => `(${x.cols.map(ident).join(', ')})`).join(', ')})
${
  many
    ? `)
SELECT *, ${col(`COUNT(*) OVER (PARTITION BY ${ident('g')}, ${PROJECT})`, 'groups')}, ${col(place(LLM_SIGNALS, [ident('g')]), 'place')}
FROM ${ident('grouped')}
ORDER BY ${ident('coarse')} DESC, ${ident('place')}, ${ident('total_ns')} DESC`
    : `ORDER BY GROUPING(${ident('agent')}) DESC, ${ident('total_ns')} DESC`
}
${limit(HARD_LIMIT, HARD_LIMIT)}`

  const series = `WITH ${calls}
SELECT ${[col(`date_bin(INTERVAL '${bucketSeconds} seconds', ${ident('ts')}, ${ts(0)})`, 'bucket'), ...PRICED_BY.map(ident), ...sums].join(', ')}
FROM ${ident('calls')}
GROUP BY 1, 2, 3, 4
ORDER BY 1
${limit(HARD_LIMIT, HARD_LIMIT)}`

  const unreadable = `SELECT ${col('COUNT(*)', 'calls')}
${from(ctx, range, [LOOKS_LIKE_CALL])}
${limit(1)}`

  return { usage, series, unreadable, bucketSeconds }
}
