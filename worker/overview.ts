// GET /api/overview (session required): every project's issues, monitors and ingest over the last 24 h, and what needs
// attention among them. No `?project=`: projects are shared by every signed-in user. D1 only, nothing from Basin.
import { Hono } from 'hono'
import type { AppEnv } from './auth'
import { OVERVIEW_LAST, type OverviewResponse } from '../shared/overview'
import { resolveRange } from '../shared/query/ast'
import { issuesOn } from './lib/issues/record'
import { overviewOf } from './lib/overview'

export const overview = new Hono<AppEnv>()

overview.onError((e, c) => {
  console.error('overview', e)
  return c.json({ error: 'internal' }, 500)
})

overview.get('/', async (c) => c.json({ ...(await overviewOf(c.env.DB, resolveRange({ last: OVERVIEW_LAST }, Date.now()))), recording: issuesOn(c.env) } satisfies OverviewResponse))
