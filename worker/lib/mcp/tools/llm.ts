import { LLM_BY, LLM_SORTS } from '../../../../shared/llm-usage'
import { dbWindow, DB_DEFAULT_SINCE } from '../../../../shared/db-view'
import { DEFAULT_LLM_VIEW, LLM_LIMIT, llmBy, llmSort, usageAnswer } from '../../../../shared/llm-view'
import { limitOf, windowParams } from '../../../../shared/query/cli-query'
import type { LlmUsageResponse } from '../../../../shared/query/responses'
import { allProjectsArg, number, projectArg, projectsOf, text, tool, windowArgs } from '../tool'

export const llmTools = [
  tool({
    name: 'llm',
    title: 'Model calls',
    description:
      'What the applications’ LLM calls cost (USD, list prices), with tokens, latency, errors and replies cut at the token limit, by model, path and service. A null cost has no known price: it is not free. An entry’s slowest call goes to trace.',
    input: {
      ...projectArg,
      ...allProjectsArg,
      ...windowArgs(DB_DEFAULT_SINCE, '7d'),
      by: text(`the list sort and limit apply to: ${LLM_BY.join(', ')}, or project with all_projects (default ${DEFAULT_LLM_VIEW.by})`).optional(),
      sort: text(`${LLM_SORTS.join(', ')} (default ${DEFAULT_LLM_VIEW.sort})`).optional(),
      limit: number(`default ${LLM_LIMIT}, at most 200`).optional(),
    },
    writes: false,
    run: async (api, a) => {
      const by = llmBy(a.by ?? DEFAULT_LLM_VIEW.by, !!a.all_projects)
      const sort = llmSort(a.sort ?? DEFAULT_LLM_VIEW.sort)
      const n = limitOf(a, LLM_LIMIT)
      const r = await api.request<LlmUsageResponse>('GET', '/api/llm/usage', { query: { project: projectsOf(a), ...windowParams(dbWindow(a)) } })
      return usageAnswer(r, by, sort, n).answer
    },
  }),
]
