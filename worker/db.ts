// The projects' database statements: which ones take the time and what to optimise (`/queries`), and one's SQL
// (`/statements/:hash`). A span carries only a statement's hash; its SQL is stored at ingest (worker/lib/sql-texts.ts).
import { Hono } from 'hono'
import type { DbQueriesResponse, StatementResponse } from '../shared/query/responses'
import { QUERY_HASH_RE } from '../shared/sql-keys'
import { dbQueries } from './lib/db-queries'
import { insightsOf, onError } from './lib/insights-route'
import { requireProject, type ProjectEnv } from './lib/project-scope'
import { pickBucket } from './lib/query/compile'
import { compileDbQueries } from './lib/query/insights'
import { getText, SQL_PREFIX } from './lib/sql-texts'

export const db = new Hono<ProjectEnv>()

db.onError(onError('db'))

// ?last=24h (the default) or ?from=&to= (epoch ms), ≤ 7d; ?project=* is every project. No SQL in here: lists show summaries
db.get('/queries', async (c) => {
  const o = await insightsOf(c, 'db')
  if (o instanceof Response) return o
  const { projects, window, ctx } = o
  if (!projects.length) return c.json({ ...(await dbQueries({ statements: [], repeats: null, callers: [], totals: [], series: [] }, pickBucket(window.to - window.from), [])), meta: { ms: 0, bytesScanned: 0, ...window } } satisfies DbQueriesResponse)
  const { bucketSeconds, ...sqls } = compileDbQueries(window, ctx)
  const { rows, meta } = await o.run(sqls)
  return c.json({ ...(await dbQueries({ ...rows, repeats: sqls.repeats === null ? null : rows.repeats }, bucketSeconds, projects)), meta } satisfies DbQueriesResponse)
})

// { hash, text }: the SQL, literals as `?`. 404 when it isn't stored: never seen in this project, or not written yet
db.get('/statements/:hash', requireProject, async (c) => {
  const hash = c.req.param('hash').toLowerCase()
  if (!QUERY_HASH_RE.test(hash)) return c.json({ error: 'invalid_hash' }, 400)
  if (!c.env.DATA) return c.json({ error: 'sql_not_stored' }, 503)
  const text = await getText(c.env.DATA, SQL_PREFIX, c.get('projectId'), hash)
  if (text === null) return c.json({ error: 'not_found' }, 404)
  c.header('cache-control', 'private, max-age=86400') // a hash's text never changes
  return c.json({ hash, text } satisfies StatementResponse)
})
