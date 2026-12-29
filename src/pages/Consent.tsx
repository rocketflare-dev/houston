import { useState } from 'react'
import { canWrite, type ConsentRequest } from '../../shared/mcp'
import { AuthFrame } from '../components/AuthFrame'
import { Icon, type IconName } from '../components/Icon'
import { api, ApiError } from '../lib/api'
import { onLinkClick, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'

/** Why there is nothing to approve: heading and what to do. */
function refusal(e: unknown): [string, string] {
  const code = e instanceof ApiError ? e.code : null
  if (code === 'not_found') return ['This request has ended', 'It expired (they last 10 minutes) or was already answered. Start again from the app you were connecting.']
  if (code === 'mcp_disabled') return ['The MCP server is off', 'An admin has turned it off, so no app can connect. Nothing was approved.']
  if (code === 'unauthorized') return ['You are signed out', 'Reload this page to sign in and continue.']
  return ['Something went wrong', 'Nothing was approved. Reload this page to try again.']
}

/**
 * `/consent?request=<id>`: where /oauth/authorize sends the browser. The user sees which app asks (its name is its own
 * claim, its host was checked) and approves or cancels; either way the browser goes back to the app.
 */
export function Consent() {
  const id = new URLSearchParams(useSearch()).get('request') ?? ''
  const user = useSession((s) => s.user)
  const { data, error } = useAsync(`consent:${id}`, (signal) =>
    id ? api<{ request: ConsentRequest }>(`/oauth/consent/${encodeURIComponent(id)}`, { signal }) : Promise.reject(new ApiError(404, 'not_found')),
  )
  const [busy, setBusy] = useState<'approve' | 'cancel' | null>(null)
  const [failed, setFailed] = useState<unknown>(null)

  async function decide(approve: boolean) {
    setBusy(approve ? 'approve' : 'cancel')
    try {
      const { redirectTo } = await api<{ redirectTo: string }>('/oauth/consent', { body: { requestId: id, approve } })
      location.assign(redirectTo)
    } catch (e) {
      setFailed(e)
      setBusy(null)
    }
  }

  const wrong = failed ?? error
  if (wrong) {
    const [heading, text] = refusal(wrong)
    return (
      <AuthFrame>
        <div className="text-center" role="alert">
          <Icon name="warning" className="tone-error mx-auto mb-3 size-9" />
          <h1 className="mb-1 text-lg font-semibold tracking-tight">{heading}</h1>
          <p className="text-muted mb-5">{text}</p>
          <a href="/" onClick={onLinkClick} className="btn btn-sm w-full">
            Open houston
          </a>
        </div>
      </AuthFrame>
    )
  }
  const r = data?.request
  if (!r)
    return (
      <AuthFrame>
        <p className="text-muted text-center" role="status">
          Loading the request…
        </p>
      </AuthFrame>
    )

  const can: [IconName, string][] = [['search', 'Read telemetry, issues, monitors, dashboards, notebooks and saved queries in every project']]
  if (user?.isAdmin) can.push(['users', 'As you are an admin: list users, ingest keys (names and prefixes only) and notification channels'])
  if (canWrite(r.scopes)) can.push(['bolt', 'Make changes: create, edit and delete monitors, dashboards, notebooks and saved queries, triage issues, and set where issue alerts go'])
  return (
    <AuthFrame>
      <h1 className="mb-1 text-center text-lg font-semibold tracking-tight break-words">Connect “{r.clientName}” to houston?</h1>
      <p className="text-muted mb-4 text-center text-[12px]">The app chose this name itself. Check the host.</p>
      <dl className="mb-4 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="text-muted">App host</dt>
        <dd className="font-mono break-all">{r.clientHost}</dd>
        <dt className="text-muted">Returns to</dt>
        <dd className="font-mono break-all">{r.redirectHost}</dd>
        <dt className="text-muted">Acts as</dt>
        <dd className="break-all">
          <span className="font-mono">{user?.email}</span>
          {user?.isAdmin ? ' (admin)' : ''}
        </dd>
      </dl>
      <h2 className="mb-1 font-medium">It will be able to</h2>
      <ul className="mb-4 flex flex-col gap-1.5">
        {can.map(([icon, text]) => (
          <li key={icon} className="flex items-start gap-2">
            <Icon name={icon} className="text-muted mt-0.5 size-4" />
            <span className="min-w-0">{text}</span>
          </li>
        ))}
      </ul>
      {r.loopbackOnly && (
        <p className="mb-4 flex items-start gap-2 text-[12px]">
          <Icon name="warning" className="tone-warning mt-px size-4" />
          <span className="min-w-0">This app runs on your own computer, where any program can pass itself off as it. Approve only if you just started connecting it.</span>
        </p>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => decide(false)}>
          {busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
        </button>
        <button type="button" className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => decide(true)}>
          {busy === 'approve' ? 'Connecting…' : 'Approve'}
        </button>
      </div>
      <p className="text-muted mt-3 text-center text-[12px]">You can disconnect it at any time under Settings, Account.</p>
    </AuthFrame>
  )
}
