import { useEffect, useState } from 'react'
import type { ApiKey, NewApiKey, Project } from '../../shared/types'
import { PageHeader } from '../components/PageChrome'
import { api, errorText } from '../lib/api'
import { onLinkClick } from '../lib/router'

const when = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '—')

export function ProjectSettings({ slug }: { slug: string }) {
  const [data, setData] = useState<{ project: Project; keys: ApiKey[] } | null>(null)
  const [missing, setMissing] = useState(false)
  const [keyName, setKeyName] = useState('')
  const [created, setCreated] = useState<NewApiKey | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = () =>
    api<{ project: Project; keys: ApiKey[] }>(`/admin/projects/${slug}`)
      .then(setData)
      .catch(() => setMissing(true))
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug])

  async function createKey(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    try {
      const { key } = await api<{ key: NewApiKey }>(`/admin/projects/${slug}/keys`, { body: { name: keyName } })
      setCreated(key)
      setKeyName('')
      await load()
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function revoke(k: ApiKey) {
    if (!confirm(`Revoke “${k.name}”? Anything sending with it will be refused.`)) return
    try {
      await api(`/admin/projects/${slug}/keys/${k.id}`, { method: 'DELETE' })
      await load()
    } catch (err) {
      setError(errorText(err))
    }
  }

  if (missing)
    return (
      <>
        <PageHeader title="Project" />
        <div className="text-muted p-4">No such project.</div>
      </>
    )
  if (!data) return <PageHeader title="Project" />

  return (
    <>
      <PageHeader
        title={
          <>
            <a href="/settings/projects" onClick={onLinkClick} className="text-muted link link-hover">
              Projects
            </a>{' '}
            / {data.project.name}
          </>
        }
      />
      <div className="flex flex-col gap-3 p-4">
        <section className="panel p-3">
          <dl className="grid grid-cols-[8rem_1fr] gap-y-1">
            <dt className="text-muted">Slug</dt>
            <dd className="font-mono">{data.project.slug}</dd>
            <dt className="text-muted">Id</dt>
            <dd className="font-mono">{data.project.id}</dd>
          </dl>
        </section>

        <section className="panel overflow-x-auto">
          <div className="flex h-10 items-center gap-2 border-b border-base-300 px-3">
            <h2 className="font-semibold">API keys</h2>
            <form onSubmit={createKey} className="ml-auto flex items-center gap-2">
              <input className="input input-xs w-44" placeholder="Key name, e.g. production" value={keyName} onChange={(e) => setKeyName(e.target.value)} required />
              <button type="submit" className="btn btn-primary btn-xs">
                Create key
              </button>
            </form>
          </div>
          {created && (
            <div className="border-b border-base-300 bg-[var(--surface-active)] p-3" role="status">
              <p className="mb-1">Copy this key now. It won’t be shown again.</p>
              <div className="flex items-center gap-2">
                <code className="select-all break-all">{created.key}</code>
                <button type="button" className="btn btn-xs" onClick={() => navigator.clipboard.writeText(created.key)}>
                  Copy
                </button>
                <button type="button" className="btn btn-ghost btn-xs ml-auto" onClick={() => setCreated(null)}>
                  Done
                </button>
              </div>
            </div>
          )}
          {error && (
            <p className="text-error px-3 py-2" role="alert">
              {error}
            </p>
          )}
          <table className="table-dense">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Key</th>
                <th scope="col">Created</th>
                <th scope="col">Last used</th>
                <th scope="col">Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.keys.map((k) => (
                <tr key={k.id} className={k.revokedAt ? 'text-muted' : undefined}>
                  <td>{k.name}</td>
                  <td className="font-mono">{k.prefix}…</td>
                  <td className="font-mono">{when(k.createdAt)}</td>
                  <td className="font-mono">{when(k.lastUsedAt)}</td>
                  <td>{k.revokedAt ? `Revoked ${when(k.revokedAt)}` : 'Active'}</td>
                  <td className="text-end">
                    {!k.revokedAt && (
                      <button type="button" className="btn btn-ghost btn-xs text-error" onClick={() => revoke(k)}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!data.keys.length && (
                <tr>
                  <td colSpan={6} className="text-muted">
                    No keys yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      </div>
    </>
  )
}
