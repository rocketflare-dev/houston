// The projects' model calls: time, tokens and cost by model, path and service. Costs are worked out here, from what each
// span reports and the prices of the day (lib/prices/), never read from the spans.
import { Hono } from 'hono'
import type { LlmUsageResponse } from '../shared/query/responses'
import type { AppEnv } from './auth'
import { insightsOf, onError } from './lib/insights-route'
import { llmUsage } from './lib/llm-usage'
import { listPrices, loadPrices } from './lib/prices/store'
import { pickBucket } from './lib/query/compile'
import { compileLlmUsage } from './lib/query/insights'

export const llm = new Hono<AppEnv>()
llm.onError(onError('llm'))

// every price in use (some 1,200) and the last sync; no project, no Basin
llm.get('/prices', async (c) => c.json(await listPrices(c.env)))

// ?last=24h (the default) or ?from=&to= (epoch ms), ≤ 7d; ?project=* is every project
llm.get('/usage', async (c) => {
  const o = await insightsOf(c, 'llm')
  if (o instanceof Response) return o
  const { projects, window, ctx } = o
  if (!projects.length) {
    const { info, priceOf } = await loadPrices(c.env)
    return c.json({ ...llmUsage({ usage: [], series: [], unreadable: [] }, priceOf, pickBucket(window.to - window.from), []), prices: info, meta: { ms: 0, bytesScanned: 0, ...window } } satisfies LlmUsageResponse)
  }
  const { bucketSeconds, ...sqls } = compileLlmUsage(window, ctx)
  const [prices, { rows, meta }] = await Promise.all([loadPrices(c.env), o.run(sqls)])
  return c.json({ ...llmUsage(rows, prices.priceOf, bucketSeconds, projects), prices: prices.info, meta } satisfies LlmUsageResponse)
})
