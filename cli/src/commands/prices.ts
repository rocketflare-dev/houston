// prices: the list prices model calls are costed with, searched, and when they were last synced.
import type { Command } from 'commander'
import { formatAgo, formatTime } from '../../../shared/format.ts'
import { PRICE_SORTS, pricesHref, priceText, syncOverdue, viewPrices, type ModelPrice, type ModelPricesResponse, type PriceView } from '../../../shared/model-prices.ts'
import { act, type Ctx } from '../context.ts'
import { cell, table } from '../output.ts'
import { oneOf } from './llm.ts'
import { limitOf } from './search.ts'

const pricesTable = (list: ModelPrice[]) =>
  table(
    list,
    [
      ...(['input', 'cacheRead', 'cacheWrite', 'output'] as const).map((k) => ({ header: { input: 'INPUT', cacheRead: 'CACHE READ', cacheWrite: 'CACHE WRITE', output: 'OUTPUT' }[k], value: (p: ModelPrice) => priceText(p[k]), right: true })),
      { header: 'FROM', value: (p) => (p.from === 'fetched' ? 'synced' : 'built in') },
      { header: 'PROVIDER', value: (p) => p.provider },
      { header: 'MODEL', value: (p) => p.model },
    ],
    '(no model matches)',
  )

function notes(ctx: Ctx, { sync: s }: ModelPricesResponse, shown: number, of: number) {
  if (ctx.json) return
  if (shown < of) ctx.note(`${shown} of ${of} models: --limit shows more`)
  const time = (ms: number) => formatTime(ms, { date: true, millis: false })
  ctx.note(
    !s.host
      ? `syncing is off: built-in prices of ${cell(s.builtIn)}`
      : s.checkedAt === null
        ? `not synced yet from ${cell(s.host)}: built-in prices of ${cell(s.builtIn)}`
        : `USD per 1M tokens; last synced ${formatAgo(s.checkedAt)} (${time(s.checkedAt)}) from ${cell(s.host)}${s.nextAt === null ? '' : `, next ${s.nextAt > Date.now() ? time(s.nextAt) : 'due now'}`}`,
  )
  if (syncOverdue(s, Date.now())) ctx.note('no sync has worked for over a day: these are the last prices that came through')
}

export function registerPrices(program: Command) {
  program
    .command('prices')
    .description('model prices: what model calls are costed with (USD per 1M tokens), and when they were last synced')
    .argument('[words...]', 'words in the model or provider name')
    .option('--provider <id>', 'one provider, as in the PROVIDER column (anthropic, openai, cloudflare, …)')
    .option('--sort <by>', PRICE_SORTS.join(', '), 'model')
    .option('--limit <n>', 'how many (default 50, at most 1000)')
    .option('--url', 'print the link to the page in Settings instead')
    .action(
      act(async (ctx, words: string[], o: { provider?: string; sort: string; limit?: string; url?: boolean }) => {
        const view: PriceView = { q: words.join(' '), provider: o.provider?.toLowerCase() ?? '', sort: oneOf('--sort', o.sort, PRICE_SORTS), reverse: false }
        const n = limitOf(o, 50)
        if (o.url) return void process.stdout.write(`${ctx.cfg.url}${pricesHref(view)}\n`)
        const r = await ctx.api().request<ModelPricesResponse>('GET', '/api/llm/prices')
        const found = viewPrices(r.prices, view)
        const shown = found.slice(0, n)
        ctx.print({ ...r, prices: shown }, () => pricesTable(shown))
        notes(ctx, r, shown.length, found.length)
      }),
    )
}
