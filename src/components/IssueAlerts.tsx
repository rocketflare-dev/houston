// The project's issue alerts on the Issues page: a button that says whether they are on, and the settings under it.
import { useCallback, useRef, useState } from 'react'
import type { IssueAlerts as Alerts, IssueAlertsResponse } from '../../shared/issues/api'
import { MAX_CHANNELS } from '../../shared/monitors'
import { api, ApiError, errorText, withProject } from '../lib/api'
import type { ChannelOption } from '../lib/monitors'
import { onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'
import { Popover } from './Popover'
import { ErrorState, Loading } from './States'

/** `envs`: the project's environments, for the picker. */
export function IssueAlerts({ project, envs, recording }: { project: string; envs: string[]; recording: boolean }) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const saved = useAsync(`issue-alerts|${project}`, (signal) => api<IssueAlertsResponse>(withProject('/issue-alerts', project), { signal }))
  const n = saved.data?.alerts.channelIds.length
  return (
    <Popover
      open={open}
      onClose={close}
      align="end"
      label="Issue alerts"
      className="w-[min(26rem,calc(100vw-2rem))] text-[13px]"
      trigger={(p) => (
        <button type="button" className="btn btn-sm" onClick={() => setOpen(!open)} {...p}>
          Alerts: {n === undefined ? (saved.error ? 'unknown' : '…') : n ? `on (${n} channel${n === 1 ? '' : 's'})` : 'off'}
        </button>
      )}
    >
      {saved.error ? <ErrorState error={saved.error} onRetry={saved.reload} /> : !saved.data ? <Loading /> : <Settings project={project} envs={envs} recording={recording} saved={saved.data.alerts} onSaved={saved.reload} />}
    </Popover>
  )
}

function Settings({ project, envs, recording, saved, onSaved }: { project: string; envs: string[]; recording: boolean; saved: Alerts; onSaved(): void }) {
  const admin = !!useSession((s) => s.user?.isAdmin)
  const channels = useAsync('channels', (signal) => api<{ channels: ChannelOption[] }>('/channels', { signal }))
  const [d, setD] = useState(saved)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const status = useRef<HTMLDivElement>(null)
  const set = (patch: Partial<Alerts>) => setD({ ...d, ...patch })
  const list = channels.data?.channels ?? []
  const on = d.channelIds.length > 0
  const dirty = JSON.stringify([[...d.channelIds].sort(), d.includeLogs, d.env]) !== JSON.stringify([[...saved.channelIds].sort(), saved.includeLogs, saved.env])
  const where = d.env === null ? 'in every environment' : `in ${d.env} only`

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try {
      setD((await api<IssueAlertsResponse>(withProject('/issue-alerts', project), { method: 'PUT', body: d })).alerts)
      onSaved()
      // Save is disabled now: without the focus in here, Esc wouldn't close the panel
      status.current?.focus()
    } catch (err) {
      setError(err)
      if (err instanceof ApiError && err.code === 'unknown_channel') channels.reload()
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={save}>
      <div role="status" ref={status} tabIndex={-1}>
        <p className="font-semibold">{on ? `Alerts ${dirty ? 'will be' : 'are'} on` : `Alerts ${dirty ? 'will be' : 'are'} off`}</p>
        {on ? (
          <ul className="mt-1 list-disc ps-4 text-[12px]">
            <li>
              Sent for new exceptions{d.includeLogs && ' and new error logs'}, and for any resolved issue that comes back, {where}.
            </li>
            <li>Not sent for {!d.includeLogs && 'new error logs without an exception, '}ignored issues, repeats of an open issue, or anything recorded while alerts were off.</li>
            <li>At most one message a minute per channel.</li>
          </ul>
        ) : (
          <p className="text-muted mt-1 text-[12px]">Nothing is sent about this project’s issues. {list.length > 0 && 'Pick a channel to turn alerts on.'}</p>
        )}
        {!recording && <p className="mt-1 text-[12px]">Issues are turned off on this server, so there is nothing new to alert on.</p>}
      </div>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1 flex w-full items-baseline justify-between">
          <span className="font-semibold">Channels</span>
          {list.length > 0 &&
            (admin ? (
              <a className="link text-[12px]" href="/settings/channels" onClick={onLinkClick}>
                Manage channels
              </a>
            ) : (
              <span className="text-muted text-[12px]">Set up by an admin</span>
            ))}
        </legend>
        {channels.loading && !channels.data ? (
          <Loading />
        ) : channels.error ? (
          <ErrorState error={channels.error} onRetry={channels.reload} />
        ) : !list.length ? (
          <p className="text-muted text-[12px]">
            There are no channels yet.{' '}
            {admin ? (
              <a className="link" href="/settings/channels" onClick={onLinkClick}>
                Add one in Settings &gt; Channels
              </a>
            ) : (
              'Ask an admin to add one (an email list or a Slack webhook).'
            )}
          </p>
        ) : (
          <div className="flex max-h-48 flex-col gap-1.5 overflow-auto">
            {list.map((c) => {
              const checked = d.channelIds.includes(c.id)
              const full = !checked && d.channelIds.length >= MAX_CHANNELS
              return (
                <label key={c.id} className="flex items-center gap-1.5" title={full ? `At most ${MAX_CHANNELS} channels` : undefined}>
                  <input type="checkbox" className="checkbox checkbox-xs" checked={checked} disabled={full} onChange={() => set({ channelIds: checked ? d.channelIds.filter((x) => x !== c.id) : [...d.channelIds, c.id] })} />
                  {c.name} <span className="text-muted">({c.kind === 'email' ? c.summary : 'Slack'})</span>
                </label>
              )
            })}
          </div>
        )}
      </fieldset>
      <label className="flex items-center justify-between gap-2">
        <span className="font-semibold">Environment</span>
        <select className="select select-sm w-auto max-w-56" value={d.env ?? ''} onChange={(e) => set({ env: e.target.value || null })}>
          <option value="">Every environment</option>
          {[...new Set([...envs, ...(d.env ? [d.env] : [])])].map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-1.5">
        <input type="checkbox" className="checkbox checkbox-xs" checked={d.includeLogs} onChange={(e) => set({ includeLogs: e.target.checked })} />
        New error logs without an exception too
      </label>
      {error !== null && (
        <p className="text-error" role="alert">
          {error instanceof ApiError && error.code === 'unknown_channel' ? 'One of the channels no longer exists. Pick again.' : errorText(error)}
        </p>
      )}
      <div>
        <button type="submit" className="btn btn-sm btn-primary" disabled={!dirty || saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}
