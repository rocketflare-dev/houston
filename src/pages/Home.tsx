// Home (/): is anything wrong, in any project? A status band with the answer and the ask box, a card per project, then
// what needs attention beside the latest deploys, dashboards and notebooks. Always every project over the last 24
// hours, whatever the switcher holds. The answer, the issues and the monitors are GET /api/overview (D1, so at once).
// Traffic, its hourly bars and deploys are one cube query each, cached for 5 min by the server; when Basin fails, only
// their parts are missing, and one note says why. Old Explorer links (/?<state>) are redirected before this renders
// (App.tsx).
import { useState } from 'react'
import { DEPLOYS_QUERY, HOME_LOAD_PATH, HOURLY_QUERY, readDeploys, readHourly, readTraffic, TRAFFIC_QUERY, type CubeLoadResponse } from '../../shared/home'
import { OVERVIEW_LAST, type OverviewResponse } from '../../shared/overview'
import { Attention } from '../components/home/Attention'
import { Panel } from '../components/home/Card'
import { ProjectCards } from '../components/home/ProjectCards'
import { Dashboards, Deploys, Notebooks } from '../components/home/Recent'
import { StatusBand } from '../components/home/StatusBand'
import { PageHeader, useProjectLock, useRefreshControl, useTimeLock } from '../components/PageChrome'
import { ErrorState, Loading } from '../components/States'
import { api, ApiError, errorText } from '../lib/api'
import { onLinkClick } from '../lib/router'
import { useAsync, useSettled } from '../lib/useAsync'
import { useSession } from '../store/session'

const REFRESH_S = 60

/** Why Basin gave nothing. Home has no range or filters to narrow, which the usual words for a timeout suggest. */
const basinError = (e: unknown) => (e instanceof ApiError && e.code === 'timeout' ? 'Basin took too long to answer.' : errorText(e))

/** One of the page's requests: `value` is null while it first loads, undefined when it failed. */
function useHome<T>(name: string, run: number, load: (signal: AbortSignal) => Promise<T>): { value: T | null | undefined; error: unknown } {
  const r = useSettled(useAsync(`home|${name}|${run}`, load))
  return r ? { value: r.data, error: r.error } : { value: null, error: null }
}

const cube = async <T,>(query: unknown, read: (r: CubeLoadResponse) => T, signal: AbortSignal) => read(await api<CubeLoadResponse>(HOME_LOAD_PATH, { body: { query }, signal }))

function NoProjects() {
  const admin = useSession((s) => !!s.user?.isAdmin)
  return (
    <Panel title="Projects">
      <p className="px-3 py-3">
        No projects yet.{' '}
        {admin ? (
          <>
            <a className="link" href="/settings/projects" onClick={onLinkClick}>
              Create one
            </a>{' '}
            to start sending telemetry.
          </>
        ) : (
          'Ask an admin to create one.'
        )}
      </p>
    </Panel>
  )
}

export function Home() {
  const [run, setRun] = useState(0)
  const refresh = () => setRun((n) => n + 1)
  useProjectLock({ label: 'All projects', title: 'Home always covers every project' })
  useTimeLock({ last: OVERVIEW_LAST }, 'Home always covers the last 24 hours')
  useRefreshControl(refresh, REFRESH_S)
  const { value: overview, error } = useHome('overview', run, (signal) => api<OverviewResponse>('/overview', { signal }))
  const traffic = useHome('traffic', run, (signal) => cube(TRAFFIC_QUERY, readTraffic, signal))
  const hourly = useHome('hourly', run, (signal) => cube(HOURLY_QUERY, readHourly, signal))
  const deploys = useHome('deploys', run, (signal) => cube(DEPLOYS_QUERY, readDeploys, signal))
  const missing = [traffic.error && 'requests, error rates and p95', hourly.error && 'hourly bars', deploys.error && 'deploys'].filter(Boolean)

  return (
    <div className="h-full overflow-auto">
      <PageHeader title="Home" />
      <StatusBand overview={overview} />
      <div className="flex flex-col gap-3 p-4">
        {!!overview?.projects.length && <ProjectCards overview={overview} traffic={traffic.value} hourly={hourly.value} />}
        {missing.length > 0 && (
          <p className="text-muted text-[12px]">
            Not shown: {missing.join(', ')}. {basinError(traffic.error || hourly.error || deploys.error)}
          </p>
        )}
        <div className="home-split">
          <div>
            {overview === null ? (
              <Panel title="Needs attention">
                <Loading />
              </Panel>
            ) : overview === undefined ? (
              <Panel title="Needs attention">
                <ErrorState error={error} onRetry={refresh} />
              </Panel>
            ) : overview.projects.length ? (
              <Attention data={overview} />
            ) : (
              <NoProjects />
            )}
          </div>
          <div className="flex flex-col gap-3">
            <Deploys deploys={deploys.value} />
            <Dashboards run={run} />
            <Notebooks run={run} />
          </div>
        </div>
      </div>
    </div>
  )
}
