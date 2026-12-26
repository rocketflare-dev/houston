// Span types on screen: the icon per category (tinted by its --span-* token), the SQL block and the chip row the
// span drawer leads with. The rules live in shared/span-types.ts and shared/sql-format.ts.
import { useMemo, useState } from 'react'
import { CATEGORY_INFO, categoryVar, type Chip, type SpanCategory } from '../../shared/span-types'
import { formatSql, type SqlTokenKind } from '../../shared/sql-format'
import { Icon, type IconName } from './Icon'

export const CATEGORY_ICON: Record<SpanCategory, IconName> = {
  db: 'database',
  ai: 'sparkles',
  'http-server': 'globe',
  'http-client': 'arrowOut',
  messaging: 'inboxStack',
  scheduled: 'clock',
  rpc: 'arrowsRightLeft',
  internal: 'cog',
}

/** The type's icon in its colour, named for screen readers and on hover. `labelled: false` when text beside it says it. */
export function SpanTypeIcon({ category, className = 'size-3.5', labelled = true }: { category: SpanCategory; className?: string; labelled?: boolean }) {
  const label = CATEGORY_INFO[category].label
  return (
    <span className="inline-flex flex-none" style={{ color: categoryVar(category) }} {...(labelled ? { role: 'img', 'aria-label': label, title: label } : { 'aria-hidden': true })}>
      <Icon name={CATEGORY_ICON[category]} className={className} strokeWidth={1.8} />
    </span>
  )
}

const SQL_CLASS: Partial<Record<SqlTokenKind, string>> = { keyword: 'sql-keyword', string: 'json-string', number: 'json-number', param: 'sql-param', comment: 'text-muted italic' }

/** A statement's text, laid out (a break before each clause) and highlighted, with a copy button for the text as sent. */
export function SqlBlock({ text }: { text: string }) {
  const tokens = useMemo(() => formatSql(text), [text])
  const [copied, setCopied] = useState(false)
  const copy = () =>
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      },
      () => {},
    )
  return (
    <div className="sql-block relative">
      <pre className="overflow-x-auto py-2 ps-3 pe-10 font-mono text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]" aria-label="Query text">
        <code>
          {tokens.map((t, i) => (
            <span key={i} className={SQL_CLASS[t.kind]}>
              {t.text}
            </span>
          ))}
        </code>
      </pre>
      <button type="button" className="btn btn-ghost btn-xs absolute inset-bs-1 inset-e-1 px-1" onClick={copy} aria-label="Copy query" title={copied ? 'Copied' : 'Copy query'}>
        <Icon name={copied ? 'check' : 'copy'} className="size-3.5" />
      </button>
      <span className="sr-only" aria-live="polite">
        {copied ? 'Query copied' : ''}
      </span>
    </div>
  )
}

export function Chips({ chips }: { chips: Chip[] }) {
  if (!chips.length) return null
  return (
    <ul className="flex flex-wrap gap-1.5 px-3 py-2" aria-label="Summary">
      {chips.map((c) => (
        <li key={c.label} className="info-chip">
          <span className="text-muted">{c.label}</span>
          <span className="font-mono">{c.value}</span>
        </li>
      ))}
    </ul>
  )
}
