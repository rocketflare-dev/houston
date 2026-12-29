import { useState } from 'react'
import type { McpSettings as Settings } from '../../shared/mcp'
import { McpUrl } from '../components/McpUrl'
import { PageHeader } from '../components/PageChrome'
import { ErrorState, Loading } from '../components/States'
import { api, errorText } from '../lib/api'
import { useAsync } from '../lib/useAsync'

/** `/settings/mcp` (admins): whether AI clients can connect to this houston, and where. */
export function McpSettings() {
  const { data, error, reload } = useAsync('mcp', (signal) => api<Settings>('/admin/mcp', { signal }))
  const [saved, setSaved] = useState<Settings | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const now = saved ?? data

  async function turn(enabled: boolean) {
    setBusy(true)
    setFailed(null)
    try {
      setSaved(await api<Settings>('/admin/mcp', { method: 'PUT', body: { enabled } }))
    } catch (e) {
      setFailed(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PageHeader title="MCP server" />
      <div className="flex max-w-4xl flex-col gap-4 p-4">
        {error ? (
          <ErrorState error={error} onRetry={reload} />
        ) : !now ? (
          <Loading />
        ) : (
          <section className="panel flex flex-col gap-3 p-3">
            <p>AI clients connect to houston here. Each person approves their own app, which then acts as them.</p>
            <label className="flex w-fit items-center gap-2 font-medium">
              <input type="checkbox" role="switch" className="toggle toggle-sm toggle-primary" checked={now.enabled} disabled={busy} onChange={(e) => turn(e.target.checked)} aria-describedby="mcp-off" />
              MCP server
              <span className="text-muted font-normal" role="status">
                {now.enabled ? 'On' : 'Off'}
              </span>
            </label>
            <p id="mcp-off" className="text-muted max-w-prose text-[12px]">
              Turning it off refuses every client at once, for everyone, and nobody can connect a new one. Connections are kept, and work again when it is turned back on unless they expired meanwhile. The app and the houston CLI are not affected.
            </p>
            {failed && (
              <p className="text-error" role="alert">
                {failed}
              </p>
            )}
            <McpUrl url={now.url} />
          </section>
        )}
      </div>
    </>
  )
}
