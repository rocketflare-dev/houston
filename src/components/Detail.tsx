import { useEffect, useState, type ReactNode } from 'react'
import { KEY_RE } from '../../shared/query/ast'

/** One value, typed by colour (strings ink, numbers/booleans/null info); objects and arrays as indented JSON. */
export function JsonValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="json-null">null</span>
  if (typeof value === 'number') return <span className="json-number">{value}</span>
  if (typeof value === 'boolean') return <span className="json-bool">{String(value)}</span>
  if (typeof value === 'string') return <span className="json-string whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</span>
  return <pre className="json-string overflow-x-auto text-[12px] leading-snug">{JSON.stringify(value, null, 2)}</pre>
}

export type FilterAction = (field: string, value: unknown, exclude: boolean) => void

const scalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v)

/** Key / value rows. With `field` and `onFilter`, scalar values get "filter by" (+) and "exclude" (−) buttons. */
export function KeyValues({ entries, field, onFilter, empty = 'None.' }: { entries: [string, unknown][]; field?: (key: string) => string | null; onFilter?: FilterAction; empty?: string }) {
  if (!entries.length) return <p className="text-muted px-3 py-1">{empty}</p>
  return (
    <dl className="kv font-mono text-[12px]">
      {entries.map(([k, v]) => {
        const f = field?.(k) ?? null
        const can = !!(f && onFilter && scalar(v))
        return (
          <div key={k} className="kv-row">
            <dt className="json-key break-all">{k}</dt>
            <dd className="min-w-0">
              <JsonValue value={v} />
            </dd>
            <dd className="kv-actions">
              {can && (
                <>
                  <button type="button" className="btn btn-ghost btn-xs px-1.5" aria-label={`Filter by ${f} = ${String(v)}`} title="Filter by this value" onClick={() => onFilter!(f!, v, false)}>
                    +
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs px-1.5" aria-label={`Exclude ${f} = ${String(v)}`} title="Exclude this value" onClick={() => onFilter!(f!, v, true)}>
                    −
                  </button>
                </>
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

export const attrField = (prefix: 'attr' | 'res') => (k: string) => (KEY_RE.test(k) ? `${prefix}.${k}` : null)

export const objectEntries = (o: unknown): [string, unknown][] => (o && typeof o === 'object' && !Array.isArray(o) ? Object.entries(o as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)) : [])

export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="border-b border-base-300 py-2">
      <div className="flex items-center gap-2 px-3 pbe-1">
        <h3 className="text-base-content text-[11px] font-semibold uppercase tracking-wider">{title}</h3>
        <div className="ms-auto flex gap-1">{actions}</div>
      </div>
      {children}
    </section>
  )
}

/** The right-hand pane: a header with a close button (and Esc), then the sections. */
export function Drawer({ title, onClose, children, label }: { title: ReactNode; onClose(): void; children: ReactNode; label: string }) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !(e.target as HTMLElement).closest?.('[role="dialog"]')) onClose()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [onClose])
  return (
    <aside className="drawer-pane" aria-label={label}>
      <header className="flex h-9 flex-none items-center gap-2 border-b border-base-300 px-3">
        <div className="min-w-0 flex-1 truncate font-medium">{title}</div>
        <button type="button" className="btn btn-ghost btn-xs" onClick={onClose} aria-label="Close details (Esc)">
          ✕
        </button>
      </header>
      <div className="drawer-body">{children}</div>
    </aside>
  )
}

/** The whole row as JSON, collapsed until asked for. */
export function RawJson({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false)
  return (
    <Section
      title="Raw"
      actions={
        <>
          <button type="button" className="btn btn-ghost btn-xs" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide' : 'Show'}
          </button>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => void navigator.clipboard?.writeText(JSON.stringify(value, null, 2))}>
            Copy
          </button>
        </>
      }
    >
      {open && <pre className="overflow-x-auto px-3 font-mono text-[12px] leading-snug">{JSON.stringify(value, null, 2)}</pre>}
    </Section>
  )
}
