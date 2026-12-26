// What `GET /api/llm/usage` answers: model calls by model, path and service, of one project or of all. Pure types and ordering, for
// the Worker, the SPA and the CLI. Costs are list prices on what each call reported; what has no price is counted
// apart (`unpriced`) and never shown as a cost of 0.
import type { TraceRef } from './db-insights.ts'
import { formatUsd } from './format.ts'
import type { ProjectName } from './types.ts'

/** The longest window `GET /api/llm/usage` takes. */
export { DB_MAX_RANGE_MS as LLM_MAX_RANGE_MS } from './db-insights.ts'

/** Each token once: `input` is what neither came from the provider's cache nor went into it. */
export type LlmTokens = { input: number; output: number; cacheRead: number; cacheWrite: number }

/** USD per 1M tokens, and where from: the daily price file or the table in the code. */
export type LlmPrice = { input: number; output: number; cacheRead?: number; cacheWrite?: number; from: 'fetched' | 'built-in' }

export type LlmStats = {
  calls: number
  errors: number
  /** Replies cut at the token limit. */
  truncated: number
  /** Calls that reported no tokens (most failed ones): their cost is unknown, and not in `unpriced`. */
  noUsage: number
  traces: number
  totalNs: number
  p50Ns: number
  p95Ns: number
  maxNs: number
  tokens: LlmTokens
  /** USD; null when nothing in it has a price. With `unpriced` tokens it is a floor. */
  cost: number | null
  /** `calls`: those with tokens whose model has no price. `tokens`: theirs, and cached ones without a cache price. */
  unpriced: { calls: number; tokens: number }
  slowest: TraceRef | null
}

/** A project's calls, all of them or those of one model. */
export type LlmProject = LlmStats & { project: ProjectName }
/**
 * One model over every project asked for (`projects`: in each, by cost). `model` is the one asked for; the provider can
 * answer with (and bill) a more specific one: `billed`.
 */
export type LlmModel = LlmStats & { provider: string | null; model: string | null; projects: LlmProject[]; billed: { model: string | null; price: LlmPrice | null }[] }
/** One project's: the same path in another has nothing to do with it. `path` null: nothing says what the trace was for. */
export type LlmPath = LlmProject & { path: string | null }
export type LlmService = LlmProject & { service: string | null }
/** The finest grouping. Its percentiles are its own: a coarser one's can't be worked out from them. */
export type LlmRow = LlmProject & { provider: string | null; model: string | null; operation: string | null; path: string | null; service: string | null; agent: string | null }

export type LlmTotals = LlmStats & {
  /** Spans named like model calls whose attributes are too large to read: in none of the numbers. */
  unreadable: number
  /** A list below was cut to LLM_MAX_GROUPS, or there were too many groups to cost each. */
  cut: boolean
  /** Slugs of the projects this left groups out of. */
  cutProjects: string[]
}

export type LlmBucket = Pick<LlmStats, 'calls' | 'errors' | 'totalNs' | 'tokens' | 'cost' | 'unpriced'> & { bucket: string; provider: string | null; model: string | null }

/** Where prices come from. `fetched` null: off, or not fetched yet; the built-in table alone. */
export type LlmPrices = {
  fetched: { host: string; at: number; checkedAt: number; models: number } | null
  /** The day the built-in table was read from the providers' pages. */
  builtIn: string
}

/** Entries in each list, by cost (over several projects: also the first by every other sort, and some of each project). */
export const LLM_MAX_GROUPS = 200

export const LLM_BY = ['model', 'path', 'service'] as const
/** Over every project there is one more. */
export const LLM_BY_ALL = [...LLM_BY, 'project'] as const
export type LlmBy = (typeof LLM_BY_ALL)[number]
export const LLM_SORTS = ['cost', 'tokens', 'calls', 'p50', 'p95', 'max', 'errors', 'truncated', 'input', 'cached', 'output'] as const
export type LlmSort = (typeof LLM_SORTS)[number]

/** What calls a model (`gen_ai.operation.name`). An agent, a workflow and a tool only hold such calls. */
export const CALL_OPS = ['chat', 'text_completion', 'generate_content', 'embeddings']
/** These can be a model's work or a plain lookup: a call when they name a model. */
export const MAYBE_OPS = ['rerank', 'retrieval']

export const allTokens = (t: LlmTokens) => t.input + t.output + t.cacheRead + t.cacheWrite
/** Every input token, cached or not. */
export const inputTokens = (t: LlmTokens) => t.input + t.cacheRead + t.cacheWrite
/** Share of the input tokens that came from the cache; null without any. */
export const cacheShare = (t: LlmTokens) => (inputTokens(t) > 0 ? t.cacheRead / inputTokens(t) : null)

/** A floor (`≥`) when some of it has no price, `unpriced` when none of it has one, `none` when no tokens were reported. */
export const costText = (s: Pick<LlmStats, 'cost' | 'unpriced'>, none = '–') => (s.cost === null ? (s.unpriced.tokens ? 'unpriced' : none) : `${s.unpriced.tokens ? '≥' : ''}${formatUsd(s.cost)}`)

const SORT_KEY: Record<LlmSort, (s: LlmStats) => number | null> = {
  cost: (s) => s.cost,
  tokens: (s) => allTokens(s.tokens),
  calls: (s) => s.calls,
  p50: (s) => s.p50Ns,
  p95: (s) => s.p95Ns,
  max: (s) => s.maxNs,
  errors: (s) => s.errors,
  truncated: (s) => s.truncated,
  input: (s) => inputTokens(s.tokens),
  cached: (s) => s.tokens.cacheRead,
  output: (s) => s.tokens.output,
}
/** Largest first, or `reverse`; without a cost last either way, equal ones by total time. */
export function sortUsage<T extends LlmStats>(list: readonly T[], by: LlmSort, reverse = false): T[] {
  const sign = reverse ? -1 : 1
  const compare = (a: T, b: T) => {
    const x = SORT_KEY[by](a)
    const y = SORT_KEY[by](b)
    return x === null || y === null ? Number(x === null) - Number(y === null) : sign * (y - x)
  }
  return [...list].sort((a, b) => compare(a, b) || b.totalNs - a.totalNs)
}
