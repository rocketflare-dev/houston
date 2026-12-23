import { useEffect } from 'react'
import { Shell } from './components/Shell'
import { navigate, useRoute, type Route } from './lib/router'
import { useSession } from './store/session'
import { AdminUsers } from './pages/AdminUsers'
import { Login } from './pages/Login'
import { Placeholder } from './pages/Placeholder'
import { Projects } from './pages/Projects'
import { ProjectSettings } from './pages/ProjectSettings'
import { Verify } from './pages/Verify'
import { Events } from './pages/Events'
import { Explorer } from './pages/Explorer'
import { Issue } from './pages/Issue'
import { Issues } from './pages/Issues'
import { Home } from './pages/Home'
import { Dashboards } from './pages/Dashboards'
import { Dashboard } from './pages/Dashboard'
import { Notebooks } from './pages/Notebooks'
import { Notebook } from './pages/Notebook'
import { legacyExplorerRedirect } from '../shared/query/url'
import { Traces } from './pages/Traces'
import { Trace } from './pages/Trace'
import { Services } from './pages/Services'
import { Tail } from './pages/Tail'
import { Monitors } from './pages/Monitors'
import { Monitor } from './pages/Monitor'
import { MonitorEdit } from './pages/MonitorEdit'
import { Channels } from './pages/Channels'
import { Account } from './pages/Account'
import { CliConfirm } from './pages/CliConfirm'
import { SETTINGS_ROUTES, SettingsLayout } from './components/SettingsLayout'
import { SETTINGS_HOME } from '../shared/settings'

/** Admin settings pages; anyone else is sent to their own settings (Account). */
const ADMIN_ONLY: Route['name'][] = ['projects', 'project', 'adminUsers', 'channels']

function Page({ route }: { route: Route }) {
  switch (route.name) {
    case 'home':
      return <Home />
    case 'dashboards':
      return <Dashboards />
    case 'dashboard':
      return <Dashboard key={route.id} id={route.id} />
    case 'notebooks':
      return <Notebooks />
    case 'notebook':
      return <Notebook key={route.id} id={route.id} />
    case 'explorer':
      return <Explorer />
    case 'traces':
      return <Traces />
    case 'trace':
      return <Trace key={route.traceId} traceId={route.traceId} />
    case 'events':
      return <Events />
    case 'issues':
      return <Issues />
    case 'issue':
      return <Issue key={route.id} id={route.id} />
    case 'services':
      return <Services />
    case 'tail':
      return <Tail />
    case 'monitors':
      return <Monitors />
    case 'monitorNew':
      return <MonitorEdit />
    case 'monitor':
      return <Monitor key={route.id} id={route.id} />
    case 'monitorEdit':
      return <MonitorEdit key={route.id} id={route.id} />
    case 'channels':
      return <Channels />
    case 'projects':
      return <Projects />
    case 'project':
      return <ProjectSettings slug={route.slug} />
    case 'adminUsers':
      return <AdminUsers />
    case 'account':
      return <Account />
    default:
      return <Placeholder title="Not found" />
  }
}

export function App() {
  const route = useRoute()
  const { user, loaded, load } = useSession()

  useEffect(() => {
    void load()
  }, [load])

  const open = route.name === 'login' || route.name === 'verify'
  // a moved page (/account, /projects, …: shared/settings.ts), or an Explorer link from before Home took /
  // (/?project=…&f=…): the same query on /explorer
  const legacy = route.name === 'redirect' ? route.to : route.name === 'home' ? legacyExplorerRedirect(location.search) : null
  useEffect(() => {
    if (legacy) navigate(legacy, true)
  }, [legacy])
  useEffect(() => {
    if (loaded && !user && !open) navigate(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`, true)
    if (loaded && user && route.name === 'login') navigate('/', true)
    if (loaded && user && !user.isAdmin && ADMIN_ONLY.includes(route.name)) navigate(SETTINGS_HOME, true)
  }, [loaded, user, open, route.name])

  if (legacy) return null
  if (route.name === 'verify') return <Verify />
  if (route.name === 'login') return <Login />
  if (!loaded || !user) return null
  if (!user.isAdmin && ADMIN_ONLY.includes(route.name)) return null
  if (route.name === 'cliConfirm') return <CliConfirm />
  return (
    <Shell route={route}>
      {SETTINGS_ROUTES.includes(route.name) ? (
        <SettingsLayout route={route}>
          <Page route={route} />
        </SettingsLayout>
      ) : (
        <Page route={route} />
      )}
    </Shell>
  )
}
