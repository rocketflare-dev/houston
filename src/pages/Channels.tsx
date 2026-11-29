import { useState } from 'react'
import { PageHeader } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, ApiError, errorText } from '../lib/api'
import { useProjectParam } from '../lib/explorer'
import type { AdminChannel, ChannelOption } from '../lib/monitors'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'
import { MonitorsTabs } from './Monitors'

type Form = { id?: string; name: string; kind: 'email' | 'slack'; to: string; url: string; hint?: string }
const blank: Form = { name: '', kind: 'email', to: '', url: '' }

const channelError = (e: unknown) => {
  if (e instanceof ApiError && e.code === 'invalid_address') return 'One of the addresses isn’t valid.'
  if (e instanceof ApiError && e.code === 'invalid_webhook') return 'Use a Slack incoming webhook URL (https://hooks.slack.com/services/…).'
  if (e instanceof ApiError && e.code === 'send_failed') return `Sending failed: ${e.detail ?? 'unknown error'}`
  return errorText(e)
}

/** Channels are shared by every project. Admins add and edit them; everyone else sees the list. */
export function Channels() {
  const project = useProjectParam()
  const { user } = useSession()
  const admin = !!user?.isAdmin
  const list = useAsync(admin ? 'admin-channels' : 'channels', (signal) =>
    admin ? api<{ channels: AdminChannel[] }>('/admin/channels', { signal }) : api<{ channels: ChannelOption[] }>('/channels', { signal }).then((r) => ({ channels: r.channels.map(asAdminLike) })),
  )
  const [form, setForm] = useState<Form | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!form) return
    setError(null)
    const config = form.kind === 'email' ? { kind: 'email', to: form.to.split(/[\s,;]+/).filter(Boolean) } : { kind: 'slack', ...(form.url.trim() && { url: form.url.trim() }) }
    try {
      if (form.id) await api(`/admin/channels/${form.id}`, { method: 'PUT', body: { name: form.name, config } })
      else await api('/admin/channels', { body: { name: form.name, config } })
      setForm(null)
      list.reload()
    } catch (err) {
      setError(channelError(err))
    }
  }

  async function test(c: AdminChannel) {
    setStatus(null)
    setError(null)
    try {
      const r = await api<{ result: 'sent' | 'logged' }>(`/admin/channels/${c.id}/test`, { body: {} })
      setStatus(r.result === 'logged' ? `No email key on this server: the test for “${c.name}” was written to the server log.` : `Test sent to “${c.name}”.`)
    } catch (err) {
      setError(channelError(err))
    }
  }

  async function remove(c: AdminChannel) {
    if (!confirm(`Delete the channel “${c.name}”?${c.monitors ? ` ${c.monitors} monitor${c.monitors > 1 ? 's' : ''} will stop notifying it.` : ''}`)) return
    try {
      await api(`/admin/channels/${c.id}`, { method: 'DELETE' })
      list.reload()
    } catch (err) {
      setError(channelError(err))
    }
  }

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Monitors">
        <MonitorsTabs current="channels" project={project} />
        {admin && (
          <button type="button" className="btn btn-sm btn-primary" onClick={() => (setForm(blank), setError(null))}>
            New channel
          </button>
        )}
      </PageHeader>
      <div className="flex flex-col gap-3 p-4">
        <p className="text-muted">Channels are shared by every project. Monitors pick the channels they notify.{admin ? '' : ' Ask an admin to add or change one.'}</p>
        {status && (
          <p className="panel px-3 py-2" role="status">
            {status}
          </p>
        )}
        {error && !form && (
          <p className="text-error" role="alert">
            {error}
          </p>
        )}
        {form && (
          <form className="panel flex flex-col gap-2 p-3" onSubmit={save} aria-label={form.id ? 'Edit channel' : 'New channel'}>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2">
                <span className="w-16">Name</span>
                <input className="input input-sm w-64" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. On call" required maxLength={120} />
              </label>
              <div className="join" role="group" aria-label="Kind">
                {(['email', 'slack'] as const).map((k) => (
                  <button key={k} type="button" className="btn btn-sm join-item" aria-pressed={form.kind === k} onClick={() => setForm({ ...form, kind: k })}>
                    {k === 'email' ? 'Email' : 'Slack'}
                  </button>
                ))}
              </div>
            </div>
            {form.kind === 'email' ? (
              <label className="flex items-start gap-2">
                <span className="w-16 pt-1">To</span>
                <textarea className="textarea textarea-sm w-[32rem] font-mono" rows={2} value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} placeholder="one or more addresses, comma or space separated" required />
              </label>
            ) : (
              <label className="flex items-center gap-2">
                <span className="w-16">Webhook</span>
                <input
                  className="input input-sm w-[32rem] font-mono"
                  type="password"
                  autoComplete="off"
                  value={form.url}
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                  placeholder={form.hint ? `${form.hint} (leave blank to keep)` : 'https://hooks.slack.com/services/…'}
                  required={!form.hint}
                />
              </label>
            )}
            {form.kind === 'slack' && <p className="text-muted text-[12px]">The webhook URL is a secret: it’s stored on the server and never shown again.</p>}
            {error && (
              <p className="text-error" role="alert">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <button type="submit" className="btn btn-sm btn-primary">
                {form.id ? 'Save' : 'Add channel'}
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => (setForm(null), setError(null))}>
                Cancel
              </button>
            </div>
          </form>
        )}
        <section className="panel overflow-x-auto">
          {list.error ? (
            <ErrorState error={list.error} onRetry={list.reload} />
          ) : !list.data ? (
            <Loading />
          ) : !list.data.channels.length ? (
            <Empty>No channels yet.{admin ? ' Add an email list or a Slack webhook.' : ''}</Empty>
          ) : (
            <table className="table-dense" aria-label="Channels">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col" className="w-20">
                    Kind
                  </th>
                  <th scope="col">Sends to</th>
                  {admin && (
                    <th scope="col" className="w-24 text-end">
                      Monitors
                    </th>
                  )}
                  {admin && <th scope="col" className="w-48" />}
                </tr>
              </thead>
              <tbody>
                {list.data.channels.map((c) => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>{c.config.kind === 'email' ? 'Email' : 'Slack'}</td>
                    <td className="max-w-[32rem] truncate font-mono text-[12px]">{c.config.kind === 'email' ? c.config.to.join(', ') : c.config.hint}</td>
                    {admin && <td className="text-end font-mono">{c.monitors}</td>}
                    {admin && (
                      <td className="whitespace-nowrap text-end">
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => test(c)}>
                          Send test
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          onClick={() => (setError(null), setForm({ id: c.id, name: c.name, kind: c.config.kind, to: c.config.kind === 'email' ? c.config.to.join(', ') : '', url: '', hint: c.config.kind === 'slack' ? c.config.hint : undefined }))}
                        >
                          Edit
                        </button>
                        <button type="button" className="btn btn-ghost btn-xs text-error" onClick={() => remove(c)}>
                          Delete
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  )
}

/** The public list in the admin table's shape: the summary stands in for the addresses. */
const asAdminLike = (c: ChannelOption): AdminChannel => ({ id: c.id, name: c.name, config: c.kind === 'email' ? { kind: 'email', to: [c.summary] } : { kind: 'slack', hint: c.summary }, monitors: 0, createdAt: 0, updatedAt: 0 })
