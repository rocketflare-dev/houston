import { useEffect, useState } from 'react'
import type { CliToken } from '../../shared/types'
import { ConnectedApps } from '../components/ConnectedApps'
import { PageHeader } from '../components/PageChrome'
import { api, errorText } from '../lib/api'
import { useSession } from '../store/session'

const when = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '—')

/** `/settings/account`: who you are, your CLI sessions (`houston login`) and the apps connected to the MCP server, which you can revoke. */
export function Account() {
  const user = useSession((s) => s.user)
  const [tokens, setTokens] = useState<CliToken[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = () =>
    api<{ tokens: CliToken[] }>('/cli-tokens')
      .then((r) => setTokens(r.tokens))
      .catch((e) => setError(errorText(e)))
  useEffect(() => {
    void load()
  }, [])

  async function revoke(t: CliToken) {
    if (!confirm(`Revoke the CLI session "${t.name}"? Commands using it will be signed out.`)) return
    setError(null)
    try {
      await api(`/cli-tokens/${t.id}`, { method: 'DELETE' })
      await load()
    } catch (e) {
      setError(errorText(e))
    }
  }

  const now = Date.now()
  const status = (t: CliToken) => (t.revokedAt ? `Revoked ${when(t.revokedAt)}` : t.expiresAt <= now ? 'Expired' : 'Active')

  return (
    <>
      <PageHeader title="Account" />
      <div className="flex max-w-4xl flex-col gap-4 p-4">
        <p>
          Signed in as <span className="font-mono">{user?.email}</span>
          {user?.isAdmin ? ' (admin)' : ''}.
        </p>
        <section className="panel">
          <header className="border-b border-base-300 px-3 py-2">
            <h2 className="font-semibold">CLI sessions</h2>
            <p className="text-muted text-[12px]">
              Each <span className="font-mono">houston login</span> adds one. They act as you and expire 90 days after their last use.
            </p>
          </header>
          {error && (
            <p className="text-error px-3 py-2" role="alert">
              {error}
            </p>
          )}
          <table className="table-dense">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Token</th>
                <th scope="col">Created</th>
                <th scope="col">Last used</th>
                <th scope="col">Expires</th>
                <th scope="col">Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tokens?.map((t) => {
                const live = !t.revokedAt && t.expiresAt > now
                return (
                  <tr key={t.id} className={live ? undefined : 'text-muted'}>
                    <td>{t.name}</td>
                    <td className="font-mono">{t.prefix}…</td>
                    <td className="font-mono">{when(t.createdAt)}</td>
                    <td className="font-mono">{when(t.lastUsedAt)}</td>
                    <td className="font-mono">{live ? when(t.expiresAt) : '—'}</td>
                    <td>{status(t)}</td>
                    <td className="text-end">
                      {live && (
                        <button type="button" className="btn btn-ghost btn-xs text-error" onClick={() => revoke(t)}>
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
              {tokens && !tokens.length && (
                <tr>
                  <td colSpan={7} className="text-muted">
                    No CLI sessions. Run <span className="font-mono">houston login</span> to add one.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
        <ConnectedApps />
      </div>
    </>
  )
}
