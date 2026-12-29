import { useState } from 'react'
import { canWrite, connectionStatus, type Connection, type ConnectionsResponse } from '../../shared/mcp'
import { api, errorText } from '../lib/api'
import { useAsync } from '../lib/useAsync'
import { McpUrl } from './McpUrl'

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')

/** Why a connection ended, when it wasn't the user's own click. */
const ENDED: Record<string, string> = {
  client: 'by the app',
  code_reused: 'its sign-in code was used twice',
  refresh_reused: 'an old token was used again',
  user_disabled: 'your account was disabled',
}

/** The account page's apps connected to the MCP server as this user. */
export function ConnectedApps() {
  const { data, error, reload } = useAsync('connections', (signal) => api<ConnectionsResponse>('/connections', { signal }))
  const [failed, setFailed] = useState<string | null>(null)

  async function revoke(c: Connection) {
    if (!confirm(`Disconnect “${c.clientName}” (${c.clientHost})? It loses access at once.`)) return
    setFailed(null)
    try {
      await api(`/connections/${c.id}`, { method: 'DELETE' })
    } catch (e) {
      setFailed(errorText(e))
    }
    reload()
  }

  const now = Date.now()
  const message = failed ?? (error ? errorText(error) : null)
  return (
    <section className="panel overflow-x-auto">
      <header className="flex flex-col gap-1 border-b border-base-300 px-3 py-2">
        <h2 className="font-semibold">Connected apps</h2>
        <p className="text-muted text-[12px]">
          AI clients that use houston through its MCP server. They act as you. A connection ends after 30 days without use, and after 90 days at most.
        </p>
        {data && <McpUrl url={data.server.url} />}
        {data && !data.server.enabled && (
          <p className="text-[12px]">
            <span className="tone-warning font-semibold">Off: </span>
            an admin has turned the MCP server off. Connections work again when it is turned back on.
          </p>
        )}
      </header>
      {message && (
        <p className="text-error px-3 py-2" role="alert">
          {message}
        </p>
      )}
      <table className="table-dense">
        <thead>
          <tr>
            <th scope="col">App</th>
            <th scope="col">Host</th>
            <th scope="col">Access</th>
            <th scope="col">Connected</th>
            <th scope="col">Last used</th>
            <th scope="col">Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {data?.connections.map((c) => {
            const status = connectionStatus(c, now)
            const why = c.revokeReason && ENDED[c.revokeReason]
            return (
              <tr key={c.id} className={status === 'active' ? undefined : 'text-muted'}>
                <td>{c.clientName}</td>
                <td className="font-mono">{c.clientHost}</td>
                <td>{canWrite(c.scopes) ? 'Read and make changes' : 'Read'}</td>
                <td className="font-mono">{when(c.createdAt)}</td>
                <td className="font-mono">{when(c.lastUsedAt)}</td>
                <td>{status === 'active' ? 'Active' : status === 'expired' ? 'Expired' : `Revoked ${when(c.revokedAt!)}${why ? ` (${why})` : ''}`}</td>
                <td className="text-end">
                  {status === 'active' && (
                    <button type="button" className="btn btn-ghost btn-xs text-error" aria-label={`Revoke ${c.clientName}`} onClick={() => revoke(c)}>
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            )
          })}
          {data && !data.connections.length && (
            <tr>
              <td colSpan={7} className="text-muted">
                No connected apps. Add the server URL in an AI client to connect one.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  )
}
