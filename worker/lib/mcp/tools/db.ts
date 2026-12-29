// The database: db_candidates, db_queries, db_query.
import { DB_KINDS, DB_SORTS } from '../../../../shared/db-insights'
import { CANDIDATES_LIMIT, candidatesAnswer, DB_DEFAULT_SINCE, dbId, dbKinds, dbSort, dbWindow, STATEMENTS_LIMIT, STATEMENTS_SORT, statementsAnswer } from '../../../../shared/db-view'
import { limitOf, windowParams, type WindowArgs } from '../../../../shared/query/cli-query'
import type { DbQueriesResponse } from '../../../../shared/query/responses'
import { noStatementText, statementAnswer } from '../../../../shared/statement-sql'
import type { Api } from '../api'
import { ToolError } from '../errors'
import { allProjectsArg, commas, number, projectArg, projectOf, projectsOf, text, tool, windowArgs } from '../tool'

const load = (api: Api, a: WindowArgs, project: string) => api.request<DbQueriesResponse>('GET', '/api/db/queries', { query: { project, ...windowParams(dbWindow(a)) } })
const window = windowArgs(DB_DEFAULT_SINCE, '7d')

export const dbTools = [
  tool({
    name: 'db_candidates',
    title: 'Database: what to optimise',
    description:
      'What to optimise in the database, most time at stake first: repeated (N+1), slow, connection, busy, large-result and failing statements, each with evidence and what to do next. Start here for database performance, then db_query with an entry’s id. Only the client’s timing is known, so say "likely".',
    input: { ...projectArg, ...allProjectsArg, ...window, kind: commas(`only these: ${DB_KINDS.join(', ')}`).optional(), limit: number(`default ${CANDIDATES_LIMIT}`).optional() },
    writes: false,
    run: async (api, a) => {
      const kinds = dbKinds(a.kind)
      const n = limitOf(a, CANDIDATES_LIMIT)
      return candidatesAnswer(await load(api, a, projectsOf(a)), kinds, n).answer
    },
  }),
  tool({
    name: 'db_queries',
    title: 'Database statements',
    description: 'Every database statement with its calls, total time, percentiles, errors, rows and repeats per trace. No SQL: db_query has it, by id.',
    input: { ...projectArg, ...allProjectsArg, ...window, sort: text(`${DB_SORTS.join(', ')} (default ${STATEMENTS_SORT})`).optional(), limit: number(`default ${STATEMENTS_LIMIT}, at most 200`).optional() },
    writes: false,
    run: async (api, a) => {
      const sort = dbSort(a.sort ?? STATEMENTS_SORT)
      const n = limitOf(a, STATEMENTS_LIMIT)
      return statementsAnswer(await load(api, a, projectsOf(a)), sort, n).answer
    },
  }),
  tool({
    name: 'db_query',
    title: 'Database statement',
    description: 'One statement: its SQL (literals show as ?), numbers, callers (which routes and jobs run it) and example traces. Compare a window before a fix with one after.',
    input: { id: text('from db_candidates or db_queries, or a span’s attribute houston.db.query_hash'), ...projectArg, ...window },
    writes: false,
    run: async (api, a) => {
      const id = dbId(a.id)
      const { answer } = await statementAnswer(api.request, { project: projectOf(a), id, range: dbWindow(a) })
      if (!answer) throw new ToolError('not_found', noStatementText(id), 'Try a longer window (since: 7d), or see db_queries.')
      return answer
    },
  }),
]
