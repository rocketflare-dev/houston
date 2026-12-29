// llm: what the model calls of a project, or (`--all-projects`) of every one together, cost in dollars, tokens and time, by
// model, path or service (or project).
import chalk from 'chalk'
import type { Command } from 'commander'
import { formatCount, formatPercent, formatTime } from '../../../shared/format.ts'
import { allTokens, cacheShare, costText, LLM_BY, LLM_SORTS, type LlmBy, type LlmStats } from '../../../shared/llm-usage.ts'
import { DEFAULT_LLM_VIEW, LLM_LIMIT, llmBy, llmHref, llmSort, usageAnswer } from '../../../shared/llm-view.ts'
import { namesOf, syncedAt } from '../../../shared/model-prices.ts'
import { ALL_PROJECTS } from '../../../shared/project-scope.ts'
import { windowParams, type WindowArgs } from '../../../shared/query/cli-query.ts'
import type { LlmUsageResponse } from '../../../shared/query/responses.ts'
import { act, type Ctx } from '../context.ts'
import { toInvalid } from '../errors.ts'
import { cell, dur, table } from '../output.ts'
import { windowOf, windowOptions } from './db.ts'
import { limitOf, metaNote } from './search.ts'

/** `in`: the projects whose calls they are. */
type Named = LlmStats & { name: string; in: string[] }

const lists: Record<LlmBy, (r: LlmUsageResponse) => Named[]> = {
  model: (r) => r.models.map((m) => ({ ...m, in: m.projects.map((p) => p.project.slug), name: `${m.model ?? '(no model)'}${m.provider ? `  ${m.provider}` : ''}` })),
  path: (r) => r.paths.map((p) => ({ ...p, in: [p.project.slug], name: p.path ?? '(unknown)' })),
  service: (r) => r.services.map((s) => ({ ...s, in: [s.project.slug], name: s.service ?? '(unknown)' })),
  project: (r) => r.projects.map((p) => ({ ...p, in: [p.project.slug], name: p.project.slug })),
}

const cost = (s: LlmStats) => costText(s, '-')

const usageTable = (list: Named[], by: LlmBy, every: boolean) =>
  table(
    list,
    [
      ...(every && by !== 'project' ? [{ header: 'PROJECT', value: (s: Named) => s.in.join(', '), max: 40 }] : []),
      { header: 'COST', value: cost, right: true, style: (t, s) => (s.unpriced.tokens ? chalk.yellow(t) : t) },
      { header: 'CALLS', value: (s) => formatCount(s.calls), right: true },
      { header: 'P50', value: (s) => dur(s.p50Ns), right: true },
      { header: 'P95', value: (s) => dur(s.p95Ns), right: true },
      { header: 'MAX', value: (s) => dur(s.maxNs), right: true },
      { header: 'ERR%', value: (s) => formatPercent(s.errors / s.calls), right: true, style: (t, s) => (s.errors ? chalk.red(t) : t) },
      { header: 'CUT', value: (s) => formatCount(s.truncated), right: true },
      { header: 'INPUT', value: (s) => formatCount(s.tokens.input), right: true },
      { header: 'CACHE READ', value: (s) => formatCount(s.tokens.cacheRead), right: true },
      { header: 'CACHE WRITE', value: (s) => formatCount(s.tokens.cacheWrite), right: true },
      { header: 'OUTPUT', value: (s) => formatCount(s.tokens.output), right: true },
      { header: by.toUpperCase(), value: (s) => s.name },
    ],
    '(no model calls in this window)',
  )

function totalsLine(r: LlmUsageResponse): string {
  const t = r.totals
  const share = cacheShare(t.tokens)
  return cell(
    [`total ${cost(t)}`, `${formatCount(t.calls)} calls`, `${formatCount(allTokens(t.tokens))} tokens`, ...(share ? [`${formatPercent(share)} of input from cache`] : []), `p95 ${dur(t.p95Ns)}`, `${formatCount(t.errors)} errors`, `${formatCount(t.truncated)} cut at the token limit`].join(', '),
  )
}

function notes(ctx: Ctx, r: LlmUsageResponse, shown: number, of: number, by: LlmBy, every: boolean) {
  if (ctx.json) return
  const { totals: t, prices } = r
  if (shown < of) ctx.note(`${shown} of ${of} ${by}s: --limit shows more`)
  if (t.cut) ctx.note(`too many groups to list or price them all${every && t.cutProjects.length ? ` (cut: ${cell(t.cutProjects.join(', '))})` : ''}: a shorter window has the rest`)
  if (t.unpriced.tokens) ctx.note(`not in the cost: ${formatCount(t.unpriced.tokens)} tokens without a known price${t.unpriced.calls ? ` (${formatCount(t.unpriced.calls)} calls to models without one)` : ''}`)
  if (t.noUsage) ctx.note(`not in the cost: ${formatCount(t.noUsage)} calls that report no tokens`)
  if (t.unreadable) ctx.note(`${formatCount(t.unreadable)} more spans look like model calls, but their attributes are too large to read`)
  const synced = syncedAt(prices.sources)
  if (t.calls) ctx.note(synced === null ? 'model prices have not all been synced: some calls may have no cost' : `list prices from ${cell(namesOf(prices.sources))}, synced ${formatTime(synced, { date: true, millis: false })}; a model they lack is unpriced`)
  metaNote(ctx, shown, r.meta)
}

export function registerLlm(program: Command) {
  windowOptions(program.command('llm').description('model calls: cost, tokens, latency, errors and cut replies, by model, path or service'))
    .option('--by <what>', `${LLM_BY.join(', ')}; with --all-projects also project`, DEFAULT_LLM_VIEW.by)
    .option('--all-projects', 'every project together, not one')
    .option('--sort <by>', LLM_SORTS.join(', '), DEFAULT_LLM_VIEW.sort)
    .option('--limit <n>', `how many (default ${LLM_LIMIT}; the server gives at most 200)`)
    .option('--url', 'print the link to the AI page instead')
    .action(
      act(async (ctx, o: WindowArgs & { by: string; sort: string; limit?: string; url?: boolean; allProjects?: boolean }) => {
        const by = toInvalid(() => llmBy(o.by, !!o.allProjects))
        const sort = toInvalid(() => llmSort(o.sort))
        const n = limitOf(o, LLM_LIMIT)
        const w = windowOf(o)
        const project = ctx.projects(o.allProjects)
        const every = project === ALL_PROJECTS
        if (o.url) return void process.stdout.write(`${ctx.cfg.url}${llmHref({ project, range: w, by, sort })}\n`)
        const r = await ctx.api().request<LlmUsageResponse>('GET', '/api/llm/usage', { query: { project, ...windowParams(w) } })
        const { answer, of } = usageAnswer(r, by, sort, n)
        const shown = lists[by](answer)
        ctx.print(answer, () => [usageTable(shown, by, every), ...(r.totals.calls ? [totalsLine(r)] : [])].join('\n\n'))
        notes(ctx, r, shown.length, of, by, every)
      }),
    )
}
