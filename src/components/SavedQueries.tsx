import { useState } from 'react'
import type { QueryInput } from '../../shared/query/ast'
import { api, errorText, withProject } from '../lib/api'
import { useAsync } from '../lib/useAsync'
import { formatTime } from '../../shared/format'
import { Popover } from './Popover'

type Saved = { id: string; name: string; query: QueryInput; columns?: string[] | null; updatedAt: number }

/** Save the current query (with the table's columns), open or delete saved ones (per project, shared by the team). */
export function SavedQueries({ project, current, columns, onOpen }: { project: string | null; current: QueryInput; columns?: string[]; onOpen(q: QueryInput, columns: string[] | null): void }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const list = useAsync(open && project ? `saved|${project}` : null, (signal) => api<{ queries: Saved[] }>(withProject('/saved-queries', project!), { signal }))

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!project) return
    setError(null)
    try {
      await api(withProject('/saved-queries', project), { body: { name, query: current, ...(columns && { columns }) } })
      setName('')
      list.reload()
    } catch (err) {
      setError(errorText(err))
    }
  }

  async function remove(q: Saved) {
    if (!project || !confirm(`Delete the saved query “${q.name}”?`)) return
    try {
      await api(withProject(`/saved-queries/${q.id}`, project), { method: 'DELETE' })
      list.reload()
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      label="Saved queries"
      align="end"
      className="w-96"
      trigger={(p) => (
        <button type="button" className="btn btn-sm" onClick={() => setOpen(!open)} disabled={!project} {...p}>
          Saved
        </button>
      )}
    >
      <form onSubmit={save} className="flex gap-2">
        <label className="flex-1">
          <span className="sr-only">Name for this query</span>
          <input className="input input-sm w-full" placeholder="Save this query as…" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} required />
        </label>
        <button type="submit" className="btn btn-primary btn-sm" disabled={!name.trim()}>
          Save
        </button>
      </form>
      {error && (
        <p className="text-error mbs-2 text-[12px]" role="alert">
          {error}
        </p>
      )}
      <div className="mbs-2 max-h-80 overflow-y-auto border-t border-base-300 pbs-1">
        {list.loading && !list.data && <p className="text-muted py-1">Loading…</p>}
        {list.error ? <p className="text-error py-1">{errorText(list.error)}</p> : null}
        {list.data && !list.data.queries.length && <p className="text-muted py-1">No saved queries in this project yet.</p>}
        <ul>
          {list.data?.queries.map((q) => (
            <li key={q.id} className="flex items-center gap-2 py-0.5">
              <button
                type="button"
                className="btn btn-ghost btn-xs min-w-0 flex-1 justify-start font-normal"
                onClick={() => {
                  onOpen(q.query, q.columns ?? null)
                  setOpen(false)
                }}
              >
                <span className="truncate">{q.name}</span>
                <span className="text-muted ms-auto font-mono text-[11px]">{q.query.signal}</span>
              </button>
              <span className="text-muted font-mono text-[11px]" title="Updated">
                {formatTime(q.updatedAt, { date: true, millis: false }).slice(0, 10)}
              </span>
              <button type="button" className="btn btn-ghost btn-xs" aria-label={`Delete ${q.name}`} onClick={() => void remove(q)}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Popover>
  )
}
