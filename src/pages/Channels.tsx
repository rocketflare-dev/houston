import { useState } from 'react'
import { PageHeader } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, ApiError, errorText } from '../lib/api'
import type { AdminChannel } from '../lib/monitors'
import { useAsync } from '../lib/useAsync'

/** What sends to a channel: "2 monitors and the issue alerts of 1 project", or ''. */
const usedBy = (c: AdminChannel) =>
  [c.monitors && `${c.monitors} monitor${c.monitors === 1 ? '' : 's'}`, c.issueProjects && `the issue alerts of ${c.issueProjects} project${c.issueProjects === 1 ? '' : 's'}`].filter(Boolean).join(' and ')

type Kind = AdminChannel['config']['kind']
const KIND: Record<Kind, string> = { email: 'Email', slack: 'Slack', echo: 'Echo' }

/** `hint`: the secret already stored, for its own kind only. */
type Form = { id?: string; name: string; kind: Kind; to: string; url: string; echoUrl: string; key: string; channel: string; hint?: { kind: Kind; text: string; url?: string } }
const blank: Form = { name: '', kind: 'email', to: '', url: '', echoUrl: '', key: '', channel: '' }

function editForm({ id, name, config: c }: AdminChannel): Form {
  const form = { ...blank, id, name, kind: c.kind }
  if (c.kind === 'email') return { ...form, to: c.to.join(', ') }
  if (c.kind === 'slack') return { ...form, hint: { kind: c.kind, text: c.hint } }
  return { ...form, echoUrl: c.url, channel: c.channel, hint: { kind: c.kind, text: c.hint, url: c.url } }
}

function configOf(f: Form) {
  if (f.kind === 'email') return { kind: f.kind, to: f.to.split(/[\s,;]+/).filter(Boolean) }
  if (f.kind === 'slack') return { kind: f.kind, ...(f.url.trim() && { url: f.url.trim() }) }
  return { kind: f.kind, url: f.echoUrl.trim(), channel: f.channel.trim(), ...(f.key.trim() && { key: f.key.trim() }) }
}

const sendsTo = ({ config: c }: AdminChannel) => (c.kind === 'email' ? c.to.join(', ') : c.kind === 'slack' ? c.hint : `${c.url.replace(/^https?:\/\//, '')} #${c.channel} ${c.hint}`)

const ECHO_ERRORS: Record<string, string> = {
  invalid_echo_url: 'Use Echo’s own https address, with nothing after it.',
  echo_key_needed: 'Paste the app’s key. A new address needs it again.',
  echo_refused: 'Echo refused that key. Make a new one in Echo: Settings → Apps.',
  echo_unreachable: 'Echo didn’t answer at that address.',
  echo_channel_needed: 'That app posts to several channels, or to none. Name one it may post to.',
  echo_channel_unknown: 'That app may not post to a channel of that name.',
}

const channelError = (e: unknown) => {
  if (e instanceof ApiError && e.code === 'invalid_address') return 'One of the addresses isn’t valid.'
  if (e instanceof ApiError && e.code === 'invalid_webhook') return 'Use a Slack incoming webhook URL (https://hooks.slack.com/services/…).'
  if (e instanceof ApiError && e.code === 'send_failed') return `Sending failed: ${e.detail ?? 'unknown error'}`
  if (e instanceof ApiError && ECHO_ERRORS[e.code]) return ECHO_ERRORS[e.code]
  return errorText(e)
}

/** `/settings/channels` (admins): where monitors and issue alerts are sent. Channels are shared by every project;
 *  each monitor, and each project for its issues, picks the ones it notifies. */
export function Channels() {
  const list = useAsync('admin-channels', (signal) => api<{ channels: AdminChannel[] }>('/admin/channels', { signal }))
  const [form, setForm] = useState<Form | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!form) return
    setError(null)
    const config = configOf(form)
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
    if (!confirm(`Delete the channel “${c.name}”?${usedBy(c) && ` It is used by ${usedBy(c)}, which will no longer notify it.`}`)) return
    try {
      await api(`/admin/channels/${c.id}`, { method: 'DELETE' })
      list.reload()
    } catch (err) {
      setError(channelError(err))
    }
  }

  const slackHint = form?.hint?.kind === 'slack' ? form.hint.text : undefined
  // the stored key is for the stored address only
  const echoHint = form?.hint?.kind === 'echo' && form.hint.url === form.echoUrl.trim().replace(/\/$/, '') ? form.hint.text : undefined

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Notification channels">
        <button type="button" className="btn btn-sm btn-primary" onClick={() => (setForm(blank), setError(null))}>
          New channel
        </button>
      </PageHeader>
      <div className="flex flex-col gap-3 p-4">
        <p className="text-muted">Channels are shared by every project. Each monitor picks the channels it notifies, and each project the ones for its issue alerts (on the Issues page).</p>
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
                {(['email', 'slack', 'echo'] as const).map((k) => (
                  <button key={k} type="button" className="btn btn-sm join-item" aria-pressed={form.kind === k} onClick={() => setForm({ ...form, kind: k })}>
                    {KIND[k]}
                  </button>
                ))}
              </div>
            </div>
            {form.kind === 'email' ? (
              <label className="flex items-start gap-2">
                <span className="w-16 pt-1">To</span>
                <textarea className="textarea textarea-sm w-[32rem] font-mono" rows={2} value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} placeholder="one or more addresses, comma or space separated" required />
              </label>
            ) : form.kind === 'slack' ? (
              <label className="flex items-center gap-2">
                <span className="w-16">Webhook</span>
                <input
                  className="input input-sm w-[32rem] font-mono"
                  type="password"
                  autoComplete="off"
                  value={form.url}
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                  placeholder={slackHint ? `${slackHint} (leave blank to keep)` : 'https://hooks.slack.com/services/…'}
                  required={!slackHint}
                />
              </label>
            ) : (
              <>
                <label className="flex items-center gap-2">
                  <span className="w-16">Address</span>
                  <input className="input input-sm w-[32rem] font-mono" type="url" value={form.echoUrl} onChange={(e) => setForm({ ...form, echoUrl: e.target.value })} placeholder="https://echo.example.com" required />
                </label>
                <label className="flex items-center gap-2">
                  <span className="w-16">Key</span>
                  <input
                    className="input input-sm w-[32rem] font-mono"
                    type="password"
                    autoComplete="off"
                    value={form.key}
                    onChange={(e) => setForm({ ...form, key: e.target.value })}
                    placeholder={echoHint ? `${echoHint} (leave blank to keep)` : 'echoapp_…'}
                    required={!echoHint}
                  />
                </label>
                <label className="flex items-center gap-2">
                  <span className="w-16">Channel</span>
                  <input className="input input-sm w-64" value={form.channel} onChange={(e) => setForm({ ...form, channel: e.target.value })} placeholder="the app’s only one" maxLength={200} />
                </label>
              </>
            )}
            {form.kind === 'slack' && <p className="text-muted text-[12px]">The webhook URL is a secret: it’s stored on the server and never shown again.</p>}
            {form.kind === 'echo' && (
              <p className="text-muted max-w-[42rem] text-[12px]">
                In Echo, add an app for houston (Settings → Apps) and copy its key: it’s stored on the server and never shown again. New alerts notify people only if the app “may notify everyone in the channel”. A monitor that watches Echo itself needs an email channel too: Echo can’t announce its own outage.
              </p>
            )}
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
            <Empty>No channels yet. Add an email list, a Slack webhook or an app in Echo.</Empty>
          ) : (
            <table className="table-dense" aria-label="Channels">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col" className="w-20">
                    Kind
                  </th>
                  <th scope="col">Sends to</th>
                  <th scope="col" className="w-64">
                    Used by
                  </th>
                  <th scope="col" className="w-48">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.data.channels.map((c) => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>{KIND[c.config.kind]}</td>
                    <td className="max-w-[32rem] truncate font-mono text-[12px]">{sendsTo(c)}</td>
                    <td className={usedBy(c) ? '' : 'text-muted'}>{usedBy(c) || 'nothing'}</td>
                    <td className="whitespace-nowrap text-end">
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => test(c)}>
                        Send test
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        onClick={() => (setError(null), setForm(editForm(c)))}
                      >
                        Edit
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs text-error" onClick={() => remove(c)}>
                        Delete
                      </button>
                    </td>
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

