import { COLUMNS, JSON_COLUMNS, type Signal } from '../../shared/query/ast'
import { formatDuration, formatTime, toMs } from '../../shared/format'
import { onLinkClick } from '../lib/router'
import { attrField, Drawer, KeyValues, objectEntries, RawJson, Section, type FilterAction } from './Detail'
import { Severity, Status, type Row } from './Results'

export const traceHref = (traceId: string, ts: unknown, project: string | null, spanId?: unknown) => {
  const p = new URLSearchParams()
  if (project) p.set('project', project)
  const ms = toMs(ts)
  if (Number.isFinite(ms)) p.set('ts', String(ms))
  if (typeof spanId === 'string' && spanId) p.set('span', spanId)
  return `/traces/${traceId}?${p}`
}

/** A log or span row: its columns, attributes and resource, with filter / exclude actions and a link to the trace. */
export function RowDetail({ row, signal, project, onFilter, onClose }: { row: Row; signal: Signal; project: string | null; onFilter: FilterAction; onClose(): void }) {
  const json = new Set(JSON_COLUMNS[signal])
  const cols = Object.keys(COLUMNS[signal])
    .filter((k) => row[k] !== null && row[k] !== undefined && row[k] !== '' && !json.has(k) && !(signal === 'logs' && k === 'body'))
    .map((k) => [k, row[k]] as [string, unknown])
  const traceId = typeof row.trace_id === 'string' && /^[0-9a-f]{32}$/.test(row.trace_id) ? row.trace_id : null
  return (
    <Drawer
      label={signal === 'logs' ? 'Log details' : 'Span details'}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          {signal === 'logs' ? <Severity value={row.severity} /> : <Status value={row.status} />}
          <span className="font-mono text-[12px]">{formatTime(toMs(row.ts), { date: true })}</span>
          {signal === 'spans' && <span className="text-muted font-mono text-[12px]">{formatDuration(Number(row.duration_ns))}</span>}
        </span>
      }
    >
      {signal === 'logs' && row.body != null && (
        <div className="border-b border-base-300 px-3 py-2">
          <pre className="font-mono text-[12px] leading-snug break-words whitespace-pre-wrap">{String(row.body)}</pre>
        </div>
      )}
      {signal === 'spans' && <div className="border-b border-base-300 px-3 py-2 font-mono text-[12px] break-all">{String(row.name ?? '')}</div>}
      {traceId && (
        <div className="flex items-center gap-2 border-b border-base-300 px-3 py-2">
          <a className="btn btn-primary btn-xs" href={traceHref(traceId, row.ts, project, row.span_id)} onClick={onLinkClick}>
            Open trace
          </a>
          <span className="text-muted truncate font-mono text-[11px]">{traceId}</span>
        </div>
      )}
      <Section title="Fields">
        <KeyValues entries={cols} field={(k) => (k === 'ts' ? null : k)} onFilter={onFilter} />
      </Section>
      <Section title="Attributes">
        <KeyValues entries={objectEntries(row.attributes)} field={attrField('attr')} onFilter={onFilter} empty="No attributes." />
      </Section>
      <Section title="Resource">
        <KeyValues entries={objectEntries(row.resource)} field={attrField('res')} onFilter={onFilter} empty="No resource attributes." />
      </Section>
      {signal === 'spans' && Array.isArray(row.events) && row.events.length > 0 && (
        <Section title={`Events (${row.events.length})`}>
          <pre className="overflow-x-auto px-3 font-mono text-[12px] leading-snug">{JSON.stringify(row.events, null, 2)}</pre>
        </Section>
      )}
      <RawJson value={row} />
    </Drawer>
  )
}
