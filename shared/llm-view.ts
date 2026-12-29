// The AI page's state in its URL, and what it shows from `GET /api/llm/usage`. Pure: the page and the CLI's
// `--url` links share it. Also the list the `llm` command picks from the answer.
//   /llm?project=shop&last=24h&by=path&chart=tokens&sort=-p95&q=orders&open=<group>
//   /llm?project=*&by=path&open=<group>&in=shop    every project, with one project's path open
import { splitTokens } from '../otel/src/pricing.ts'
import { assignSeries, SERIES_COUNT } from './colors.ts'
import { allTokens, CALL_OPS, LLM_BY, LLM_BY_ALL, LLM_SORTS, MAYBE_OPS, sortUsage, type LlmBucket, type LlmBy, type LlmModel, type LlmPrice, type LlmProject, type LlmRow, type LlmSort, type LlmStats, type LlmTokens } from './llm-usage.ts'
import { ALL_PROJECTS } from './project-scope.ts'
import type { Filter, TimeRange } from './query/ast.ts'
import { CliSyntaxError, oneOf } from './query/cli-filters.ts'
import { withRange } from './query/range.ts'
import type { HistogramResponse, LlmUsageResponse, Row } from './query/responses.ts'
import { drawerProject, isOneOf, matchesWords, MAX_TEXT, parseIn, parseSort, sortParam, withParams, type SortState } from './table-view.ts'
import type { ProjectName } from './types.ts'

export const LLM_PATH = '/llm'
export const LLM_CHARTS = ['cost', 'tokens', 'time', 'calls'] as const
export type LlmChart = (typeof LLM_CHARTS)[number]
export const LLM_VIEW_SORTS = [...LLM_SORTS, 'name'] as const
export type LlmViewSort = (typeof LLM_VIEW_SORTS)[number]

export type LlmView = SortState<LlmViewSort> & {
  by: LlmBy
  chart: LlmChart
  /** words of a group's name or provider */
  q: string
  /** the group in the drawer (`LlmGroup.id`), one of the grouping's */
  open: string | null
  /** whose it is, on a page of every project (`openGroup`); a model and a project need none */
  in: string | null
}

const isShared = (by: LlmBy) => by === 'model' || by === 'project'

export const DEFAULT_LLM_VIEW: LlmView = { by: 'model', chart: 'cost', sort: 'cost', reverse: false, q: '', open: null, in: null }

/** Names are at most 200 characters, a model's id has two. */
const MAX_ID = 420

/** Anything that doesn't parse gets its default: a hand-edited link still opens. By project is for every project only. */
export function parseLlmView(search: string): LlmView {
  const p = new URLSearchParams(search)
  const given = p.get('by') ?? ''
  const by = isOneOf(p.get('project') === ALL_PROJECTS ? LLM_BY_ALL : LLM_BY, given) ? given : DEFAULT_LLM_VIEW.by
  const chart = p.get('chart') ?? ''
  const open = p.get('open')?.slice(0, MAX_ID) || null
  return {
    by,
    chart: isOneOf(LLM_CHARTS, chart) ? chart : DEFAULT_LLM_VIEW.chart,
    ...parseSort(p.get('sort'), LLM_VIEW_SORTS, DEFAULT_LLM_VIEW.sort),
    q: (p.get('q') ?? '').slice(0, MAX_TEXT),
    // a project's group is none of the models
    open: given === 'project' && by !== given ? null : open,
    in: open !== null && !isShared(by) ? parseIn(p) : null,
  }
}

/** `search` with this view in it, defaults left out and everything else (project, range) kept; without the `?`. */
export function withLlmView(search: string, patch: Partial<LlmView>): string {
  const now = parseLlmView(search)
  const v = { ...now, ...patch }
  // another grouping has other groups
  if (v.by !== now.by && patch.open === undefined) v.open = null
  if (v.open === null || isShared(v.by) || (patch.open !== undefined && patch.in === undefined)) v.in = null
  return withParams(search, { by: v.by === DEFAULT_LLM_VIEW.by ? '' : v.by, chart: v.chart === DEFAULT_LLM_VIEW.chart ? '' : v.chart, sort: sortParam(v, DEFAULT_LLM_VIEW.sort), q: v.q, open: v.open ?? '', in: v.in ?? '' })
}

/** The group in the drawer of a page of `scope`; null for none, or another project's. `slug` null: a model's, over every project. */
export function openGroup(v: Pick<LlmView, 'by' | 'open' | 'in'>, scope: string | null): { slug: string | null; id: string; key: string } | null {
  if (v.open === null) return null
  const slug = scope === ALL_PROJECTS && v.by === 'model' ? null : v.by === 'project' ? v.open : drawerProject(scope, v.in)
  return slug === null && v.by !== 'model' ? null : { slug, id: v.open, key: keyOf(slug, v.open) }
}

/** The query string that narrows a page of every project to one: a group of another project closes, the rest stays. */
export function narrowLlm(search: string, slug: string): string {
  const v = parseLlmView(search)
  const open = v.by === 'project' ? null : openGroup(v, ALL_PROJECTS)
  return withLlmView(withParams(search, { project: slug }), { by: v.by === 'project' ? 'model' : v.by, open: open && (open.slug ?? slug) === slug ? open.id : null })
}

export const llmHref = (o: { project: string; range: TimeRange } & Partial<LlmView>) => {
  const { project, range, ...view } = o
  return `${LLM_PATH}?${withLlmView(withRange(new URLSearchParams({ project }).toString(), range), view)}`
}

// --- groups ---

/**
 * An entry of the chosen list. `name` null: the spans don't say. `provider` only of a model. `projects`: whose calls
 * they are, by cost; only a model of several projects has more than one. `key`: unique in the list, `openGroup`'s.
 */
export type LlmGroup = LlmStats & { key: string; id: string; name: string | null; provider: string | null; projects: LlmProject[] }

/** `~`: no name. A model's id has its provider in front, since two can serve the same one. */
const nameId = (name: string | null) => name ?? '~'
export const modelId = (m: { provider: string | null; model: string | null }) => `${m.provider ?? ''}~${m.model ?? ''}`

const keyOf = (slug: string | null, id: string) => `${slug ?? ''}/${id}`

const idOf = (by: LlmBy, r: Pick<LlmRow, 'project' | 'provider' | 'model' | 'path' | 'service'>) => (by === 'model' ? modelId(r) : by === 'project' ? r.project.slug : nameId(r[by]))

/** The chosen list of a page of `scope`. */
export function groupsOf(r: Pick<LlmUsageResponse, 'projects' | 'models' | 'paths' | 'services'>, by: LlmBy, scope: string | null): LlmGroup[] {
  if (by === 'model') return r.models.map((m) => ({ ...m, key: keyOf(scope === ALL_PROJECTS ? null : scope, modelId(m)), id: modelId(m), name: m.model }))
  const own = (p: LlmProject, id: string, name: string | null): LlmGroup => ({ ...p, key: keyOf(p.project.slug, id), id, name, provider: null, projects: [p] })
  if (by === 'path') return r.paths.map((p) => own(p, nameId(p.path), p.path))
  if (by === 'service') return r.services.map((s) => own(s, nameId(s.service), s.service))
  return r.projects.map((p) => own(p, p.project.slug, p.project.name))
}

/** Its one project; null for a model that several call. */
export const projectOf = (g: Pick<LlmGroup, 'projects'>): ProjectName | null => (g.projects.length === 1 ? g.projects[0].project : null)

export const matchesGroup = (g: Pick<LlmGroup, 'name' | 'provider'>, q: string) => matchesWords(`${g.name ?? 'unknown'} ${g.provider ?? ''}`, q)

/** As `sortUsage`; names A to Z, those without one last either way. */
export function sortGroups(list: readonly LlmGroup[], v: SortState<LlmViewSort>): LlmGroup[] {
  if (v.sort !== 'name') return sortUsage(list, v.sort, v.reverse)
  const sign = v.reverse ? -1 : 1
  return [...list].sort((a, b) => (a.name === null || b.name === null ? Number(a.name === null) - Number(b.name === null) : sign * a.name.localeCompare(b.name)))
}

/** The finest groups inside one: its split by everything else, each with percentiles of its own. `slug` null: in every project. */
export const partsOf = (rows: readonly LlmRow[], by: LlmBy, id: string, slug: string | null) => rows.filter((r) => idOf(by, r) === id && (slug === null || r.project.slug === slug))

/** Under this many calls a p95 is next to the slowest call, and says little about the next one. */
export const FEW_CALLS = 20

export type PriceUsed = { provider: string | null; model: string | null; price: LlmPrice | null }
/** The prices of the models a group called, by the name each one answered as. */
export function pricesOf(models: readonly LlmModel[], parts: readonly LlmRow[]): PriceUsed[] {
  const ids = new Set(parts.map(modelId))
  return models.filter((m) => ids.has(modelId(m))).flatMap((m) => m.billed.map((b) => ({ provider: m.provider, ...b })))
}

// --- chart ---

export type ModelSeries = { /** by model id: its series, named so that no two are alike */ names: Map<string, string>; /** colour step by series name */ colors: Map<string, number>; /** models in "other" */ others: number }

/**
 * The models the chart names, as many as there are series colours: those with the largest share of any one of its measures. One choice for all of them, so a
 * model keeps its series and colour when the measure changes.
 */
export function modelSeries(models: readonly LlmModel[]): ModelSeries {
  const measures = [(m: LlmStats) => m.cost ?? 0, (m: LlmStats) => allTokens(m.tokens), (m: LlmStats) => m.totalNs, (m: LlmStats) => m.calls]
  const sums = measures.map((of) => models.reduce((n, m) => n + of(m), 0))
  const share = (m: LlmModel) => Math.max(...measures.map((of, i) => (sums[i] > 0 ? of(m) / sums[i] : 0)))
  const top = [...models].sort((a, b) => share(b) - share(a) || modelId(a).localeCompare(modelId(b))).slice(0, SERIES_COUNT)
  const count = (model: string | null) => top.filter((m) => m.model === model).length
  const names = new Map(top.map((m) => [modelId(m), `${m.model ?? '(no model)'}${count(m.model) > 1 ? ` (${m.provider ?? 'no provider'})` : ''}`]))
  return { names, colors: assignSeries(names.values()), others: models.length - top.length }
}

const MEASURE: Record<LlmChart, (b: LlmBucket) => number | null> = { cost: (b) => b.cost, tokens: (b) => allTokens(b.tokens), time: (b) => b.totalNs, calls: (b) => b.calls }

/** One measure per bucket and series as the chart takes it. What has no price has no cost to draw: it is left out. */
export function llmHistogram(r: Pick<LlmUsageResponse, 'series' | 'meta'>, chart: LlmChart, series: ModelSeries): HistogramResponse {
  const buckets = r.series.buckets.flatMap((b): Row[] => {
    const value = MEASURE[chart](b)
    if (value === null) return []
    const model = series.names.get(modelId(b))
    return [{ bucket: b.bucket, value, ...(model === undefined ? { other: true } : { model }) }]
  })
  return { buckets, bucketSeconds: r.series.bucketSeconds, topN: null, meta: r.meta }
}

// --- one group's calls ---

const OP = 'gen_ai.operation.name'
const REQUEST_MODEL = 'gen_ai.request.model'
const RESPONSE_MODEL = 'gen_ai.response.model'
const attr = (key: string, op: Filter['op'], value: Filter['value']): Filter => ({ field: `attr.${key}`, op, value })
/** A name the API cut ends in `…`: the start is all there is to go by. */
const named = (field: string, name: string): Filter => (name.length === 200 && name.endsWith('…') ? { field, op: 'starts_with', value: name.slice(0, -1) } : { field, op: 'eq', value: name })

/** Calls by their operation. One without an operation counts when it names a model (`parts` says whether there are any). */
const isCallFilter = (parts: readonly LlmRow[]): Filter[] =>
  parts.some((r) => r.operation === null) ? [attr(REQUEST_MODEL, 'exists', true), attr(OP, 'not_in', ['invoke_agent', 'create_agent', 'invoke_workflow', 'execute_tool'])] : [attr(OP, 'in', [...CALL_OPS, ...MAYBE_OPS])]

/**
 * The span filters that find a model's, a service's or a whole project's calls, in that project; null for a path, which is on another span of the trace.
 * They can let a few others through (`callsOf` drops those).
 */
export function callFilters(by: LlmBy, g: Pick<LlmGroup, 'name' | 'provider'>, models: readonly LlmModel[], parts: readonly LlmRow[]): Filter[] | null {
  if (by === 'path') return null
  if (by === 'project') return isCallFilter(parts)
  if (by === 'service') return [g.name === null ? { field: 'service', op: 'exists', value: false } : named('service', g.name), ...isCallFilter(parts)]
  const shared = models.filter((m) => m.model === g.name).length > 1
  return [
    ...(g.name === null ? [attr(REQUEST_MODEL, 'exists', false), attr(RESPONSE_MODEL, 'exists', false)] : [named(`attr.${REQUEST_MODEL}`, g.name)]),
    ...isCallFilter(parts),
    ...(shared && g.provider !== null ? [named('attr.gen_ai.provider.name', g.provider)] : []),
  ]
}

const text = (v: unknown) => (typeof v === 'string' && v ? v : null)
const count = (...vs: unknown[]) => vs.map((v) => (v == null || v === '' ? NaN : Number(v))).find((n) => n >= 0)

export type LlmCall = { row: Row; model: string | null; failed: boolean; /** null: it reported none */ tokens: LlmTokens | null }

/** Spans as calls, newest first: without lookups that name no model, and without a call recorded a second time around another one's span. */
export function callsOf(rows: readonly Row[]): LlmCall[] {
  const calls = rows.map((row) => {
    const a = (row.attributes && typeof row.attributes === 'object' ? row.attributes : {}) as Record<string, unknown>
    const model = text(a[REQUEST_MODEL]) ?? text(a[RESPONSE_MODEL])
    const op = text(a[OP])
    const used = [
      count(a['gen_ai.usage.input_tokens'], a['gen_ai.usage.prompt_tokens']),
      count(a['gen_ai.usage.output_tokens'], a['gen_ai.usage.completion_tokens']),
      count(a['gen_ai.usage.cache_read.input_tokens'], a['gen_ai.usage.cache_read_input_tokens']),
      count(a['gen_ai.usage.cache_creation.input_tokens'], a['gen_ai.usage.cache_creation_input_tokens']),
    ]
    const isCall = CALL_OPS.includes(op ?? '') || (text(a[REQUEST_MODEL]) !== null && (op === null || MAYBE_OPS.includes(op)))
    return { isCall, call: { row, model, failed: row.status === 'ERROR', tokens: used.some((n) => n !== undefined) ? splitTokens(...used) : null } }
  })
  const inner = new Set(calls.filter((c) => c.isCall).map((c) => JSON.stringify([c.call.row.trace_id, c.call.row.parent_span_id, c.call.model])))
  return calls.filter((c) => c.isCall && !inner.has(JSON.stringify([c.call.row.trace_id, c.call.row.span_id, c.call.model]))).map((c) => c.call)
}

// --- the command ---

export const LLM_LIMIT = 50

/** `every`: over every project, the only time there is a list by project. */
export function llmBy(v: string, every: boolean): LlmBy {
  if (v === 'project' && !every) throw new CliSyntaxError('--by project needs --all-projects.')
  return oneOf<LlmBy>('--by', v, LLM_BY_ALL)
}
export const llmSort = (v: string): LlmSort => oneOf('--sort', v, LLM_SORTS)

/** `llm`: everything the API said, with the chosen list sorted and cut to `n`; `of` is how long it was. */
export function usageAnswer(r: LlmUsageResponse, by: LlmBy, sort: LlmSort, n: number): { answer: LlmUsageResponse; of: number } {
  const key = `${by}s` as const
  return { answer: { ...r, [key]: sortUsage<LlmStats>(r[key], sort).slice(0, n) } as LlmUsageResponse, of: r[key].length }
}
