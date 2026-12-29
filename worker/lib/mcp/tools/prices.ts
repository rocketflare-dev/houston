import { PRICE_SORTS, PRICES_LIMIT, PRICES_SORT, pricesAnswer, priceViewFrom, type ModelPricesResponse } from '../../../../shared/model-prices'
import { limitOf } from '../../../../shared/query/cli-query'
import { number, strings, text, tool } from '../tool'

export const pricesTools = [
  tool({
    name: 'prices',
    title: 'Model prices',
    description: 'List prices of LLM models (USD per 1M tokens), what llm works out costs with, and when they were last synced.',
    input: {
      words: strings('words in the model or provider name, e.g. ["opus"]').optional(),
      provider: text('one provider: anthropic, openai, cloudflare, …').optional(),
      sort: text(`${PRICE_SORTS.join(', ')} (default ${PRICES_SORT})`).optional(),
      limit: number(`default ${PRICES_LIMIT}, at most 1000`).optional(),
    },
    writes: false,
    run: async (api, a) => {
      const view = priceViewFrom(a.words ?? [], { provider: a.provider, sort: a.sort ?? PRICES_SORT })
      const n = limitOf(a, PRICES_LIMIT)
      return pricesAnswer(await api.request<ModelPricesResponse>('GET', '/api/llm/prices'), view, n).answer
    },
  }),
]
