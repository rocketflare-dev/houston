// Basin's rows for the projects' model calls (query/insights.ts) as `GET /api/llm/usage` answers them. Each list has rows
// of its own for the numbers, and parts split by what sets the price: a group's cost is the sum of its parts'.
import { costOf } from '../../otel/src/pricing'
import { allTokens, LLM_MAX_GROUPS, LLM_SORTS, sortUsage, type LlmBucket, type LlmModel, type LlmPath, type LlmProject, type LlmRow, type LlmService, type LlmStats, type LlmTokens, type LlmTotals } from '../../shared/llm-usage'
import type { LlmUsageResponse, Row } from '../../shared/query/responses'
import type { ProjectName, ProjectRef } from '../../shared/types'
import { msTimestamp } from './basin'
import { num, ownerOf, text, traceRef } from './db-queries'
import { pickRows } from './pick-rows'
import type { PriceOf } from './prices/store'
import { HARD_LIMIT } from './query/compile'
import { llmSetOf, type LlmList } from './query/insights'

/** Names are the sender's; no list needs more of one. */
const MAX_NAME = 200
const name = (v: unknown) => {
  const s = text(v)
  return s && s.length > MAX_NAME ? s.slice(0, MAX_NAME - 1) + '…' : s
}
const tokensOf = (r: Row): LlmTokens => ({ input: num(r.uncached_tokens), output: num(r.output_tokens), cacheRead: num(r.cache_read_tokens), cacheWrite: num(r.cache_write_tokens) })

type Cost = Pick<LlmStats, 'cost' | 'unpriced'>
const noCost = (): Cost => ({ cost: null, unpriced: { calls: 0, tokens: 0 } })

/** A part's price: the model that answered, else the one asked for (an answer can name one no list has). */
const priceFor = (r: Row, priceOf: PriceOf) => priceOf(text(r.provider), text(r.billed)) ?? priceOf(text(r.provider), text(r.model))

/** Adds a part's cost to a group's. Calls without usage cost something nobody knows: `noUsage` counts them. */
function addPart(to: Cost, r: Row, priceOf: PriceOf) {
  const used = num(r.used_calls)
  if (!used) return
  const tokens = tokensOf(r)
  const price = priceFor(r, priceOf)
  if (!price) {
    to.unpriced.calls += used
    to.unpriced.tokens += allTokens(tokens)
    return
  }
  const { usd, unpriced } = costOf(price, tokens)
  to.unpriced.tokens += unpriced
  if (usd !== null) to.cost = (to.cost ?? 0) + usd
}

const statsOf = (r: Row, cost: Cost): LlmStats => ({
  calls: num(r.calls),
  errors: num(r.errors),
  truncated: num(r.truncated),
  noUsage: num(r.calls) - num(r.used_calls),
  traces: num(r.traces),
  totalNs: num(r.total_ns),
  p50Ns: num(r.p50_ns),
  p95Ns: num(r.p95_ns),
  maxNs: num(r.max_ns),
  tokens: tokensOf(r),
  ...cost,
  slowest: traceRef(r.slowest),
})

/** A group within its list; a part has the same columns and `billed`. */
const groupKey = (of: LlmList, r: Row) =>
  JSON.stringify(
    {
      total: [],
      model: [r.provider, r.model],
      project: [r.project_id],
      projectModel: [r.project_id, r.provider, r.model],
      path: [r.project_id, r.path],
      service: [r.project_id, r.service],
      row: [r.project_id, r.provider, r.model, r.operation, r.path, r.service, r.agent],
    }[of],
  )

/** A group's numbers as its only project's. */
const inProject = ({ calls, errors, truncated, noUsage, traces, totalNs, p50Ns, p95Ns, maxNs, tokens, cost, unpriced, slowest }: LlmStats, project: ProjectName): LlmProject => ({ project, calls, errors, truncated, noUsage, traces, totalNs, p50Ns, p95Ns, maxNs, tokens, cost, unpriced, slowest })

export type LlmRows = { usage: Row[]; series: Row[]; unreadable: Row[] }

/** The response, without its prices and meta. `projects`: the ones the rows were asked for. */
export function llmUsage(rows: LlmRows, priceOf: PriceOf, bucketSeconds: number, projects: readonly ProjectRef[]): Omit<LlmUsageResponse, 'prices' | 'meta'> {
  const many = projects.length > 1
  const owner = ownerOf(projects)
  const groups: Record<LlmList, Row[]> = { total: [], model: [], project: [], projectModel: [], path: [], service: [], row: [] }
  const costs = new Map<string, Cost>()
  const billed = new Map<string, LlmModel['billed']>()
  const add = (of: LlmList, r: Row) => {
    const k = of + groupKey(of, r)
    addPart(costs.get(k) ?? costs.set(k, noCost()).get(k)!, r, priceOf)
  }
  for (const r of rows.usage) {
    const set = llmSetOf(r.g, many)
    if (!set) continue
    if (!set.cost) groups[set.of].push(r)
    else add(set.of, r)
    if (set.cost && set.of === 'project') add('projectModel', r)
    if (set.cost && set.of === 'total') {
      add('model', r)
      const k = groupKey('model', r)
      const list = billed.get(k) ?? billed.set(k, []).get(k)!
      list.push({ model: name(r.billed), price: priceFor(r, priceOf) })
    }
  }

  const list = <T>(of: LlmList, more: (r: Row) => T): (LlmStats & T)[] => sortUsage(groups[of].map((r) => ({ ...more(r), ...statsOf(r, costs.get(of + groupKey(of, r)) ?? noCost()) })), 'cost')
  /** A list whose rows are each a project's. */
  const owned = <T>(of: LlmList, more: (r: Row) => T): (LlmProject & T)[] => list(of, (r) => ({ project: owner(r)!, ...more(r) }))
  // one project's rows don't name it, and its totals are all of them
  const byModel = new Map<string, LlmProject[]>()
  for (const { key, ...p } of many ? owned('projectModel', (r) => ({ key: groupKey('model', r) })) : []) byModel.set(key, [...(byModel.get(key) ?? []), p])
  const total = statsOf(groups.total[0] ?? {}, costs.get('total[]') ?? noCost())
  const lists = {
    models: list('model', (r) => ({ key: groupKey('model', r), provider: name(r.provider), model: name(r.model), billed: billed.get(groupKey('model', r)) ?? [] })).map(
      ({ key, ...m }): LlmModel => ({ ...m, projects: many ? (byModel.get(key) ?? []) : [inProject(m, owner({})!)] }),
    ),
    paths: owned('path', (r) => ({ path: name(r.path) })) satisfies LlmPath[],
    services: owned('service', (r) => ({ service: name(r.service) })) satisfies LlmService[],
    rows: owned('row', (r) => ({ provider: name(r.provider), model: name(r.model), operation: name(r.operation), path: name(r.path), service: name(r.service), agent: name(r.agent) })) satisfies LlmRow[],
  }
  const cutProjects = new Set<string>()
  const top = <T extends LlmProject>(l: T[]) => {
    if (l.length <= LLM_MAX_GROUPS) return l
    const picked = many ? pickRows(LLM_SORTS.map((by) => sortUsage(l, by)), LLM_MAX_GROUPS) : new Set(l.slice(0, LLM_MAX_GROUPS))
    for (const x of l) if (!picked.has(x)) cutProjects.add(x.project.slug)
    return l.filter((x) => picked.has(x))
  }
  const [paths, services, finest] = [top(lists.paths), top(lists.services), top(lists.rows)]
  // Basin's own limit: fewer groups of a kind came than it says the project has
  if (many && rows.usage.length >= HARD_LIMIT) {
    const got = new Map<string, number>()
    const keyOf = (r: Row) => JSON.stringify([r.project_id, r.g])
    for (const r of rows.usage) got.set(keyOf(r), (got.get(keyOf(r)) ?? 0) + 1)
    for (const r of rows.usage) if (r.project_id != null && got.get(keyOf(r))! < num(r.groups)) cutProjects.add(owner(r)!.slug)
  }
  const cut = rows.usage.length >= HARD_LIMIT || rows.series.length >= HARD_LIMIT || Object.values(lists).some((l) => l.length > LLM_MAX_GROUPS)
  const totals: LlmTotals = { ...total, unreadable: num(rows.unreadable[0]?.calls), cut, cutProjects: [...cutProjects].sort() }

  const buckets = new Map<string, LlmBucket>()
  for (const r of rows.series) {
    const k = JSON.stringify([r.bucket, r.provider, r.model])
    const b = buckets.get(k) ?? buckets.set(k, { bucket: String(msTimestamp(r.bucket)), provider: name(r.provider), model: name(r.model), calls: 0, errors: 0, totalNs: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...noCost() }).get(k)!
    b.calls += num(r.calls)
    b.errors += num(r.errors)
    b.totalNs += num(r.total_ns)
    const t = tokensOf(r)
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) b.tokens[key] += t[key]
    addPart(b, r, priceOf)
  }
  return {
    totals,
    projects: many ? owned('project', () => ({})) : total.calls ? [inProject(total, owner({})!)] : [],
    models: lists.models.slice(0, LLM_MAX_GROUPS),
    paths,
    services,
    rows: finest,
    series: { bucketSeconds, buckets: [...buckets.values()] },
  }
}
