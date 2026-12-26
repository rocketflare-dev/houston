import { COLUMNS, JSON_COLUMNS, type Signal } from '../../shared/query/ast'
import { formatDuration, formatTime, toMs } from '../../shared/format'
import { traceHref } from '../../shared/query/url'
import { eventsHref } from '../../shared/events'
import { spanSql } from '../../shared/span-types'
import { isSqlText } from '../../shared/sql-keys'
import { traceEvents } from '../../shared/trace-events'
import { onLinkClick } from '../lib/router'
import { attrField, Drawer, KeyValues, objectEntries, RawJson, Section, type FilterAction } from './Detail'
import { EventList } from './EventList'
import { IssueLink, useIssueIdentity } from './IssueParts'
import { Severity, Status, type Row } from './Results'
import { SpanSql } from './SpanSql'

/** A log or span row: its columns, attributes and resource, with filter / exclude actions and links to the trace and, for an error, its issue. */
export function RowDetail({ row, signal, project, onFilter, onClose }: { row: Row; signal: Signal; project: string | null; onFilter: FilterAction; onClose(): void }) {
  const json = new Set(JSON_COLUMNS[signal])
  const cols = Object.keys(COLUMNS[signal])
    .filter((k) => row[k] !== null && row[k] !== undefined && row[k] !== '' && !json.has(k) && !(signal === 'logs' && k === 'body'))
    .map((k) => [k, row[k]] as [string, unknown])
  const traceId = typeof row.trace_id === 'string' && /^[0-9a-f]{32}$/.test(row.trace_id) ? row.trace_id : null
  const event = signal === 'logs' && typeof row.event_name === 'string' && row.event_name ? row.event_name : null
  const issue = useIssueIdentity(signal === 'logs' ? 'logs' : 'spans', row, project)
  const events = signal === 'spans' ? traceEvents([row], [], toMs(row.ts)) : []
  const sql = signal === 'spans' ? spanSql(row) : null
  const attributes = objectEntries(row.attributes).filter(([k]) => !sql || !isSqlText(k)) // the SQL has its own block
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
      {event && (
        <div className="flex items-baseline gap-2 border-b border-base-300 px-3 py-2">
          <span className="min-w-0 font-mono text-[12px] font-semibold break-all">{event}</span>
          <a className="link ms-auto flex-none text-[12px]" href={eventsHref({ project, name: event })} onClick={onLinkClick}>
            All of these
          </a>
        </div>
      )}
      {signal === 'logs' && row.body != null && (
        <div className="border-b border-base-300 px-3 py-2">
          <pre className="font-mono text-[12px] leading-snug break-words whitespace-pre-wrap">{String(row.body)}</pre>
        </div>
      )}
      {signal === 'spans' && <div className="border-b border-base-300 px-3 py-2 font-mono text-[12px] break-all">{String(row.name ?? '')}</div>}
      {sql && <SpanSql sql={sql} project={project} />}
      {(traceId || issue) && (
        <div className="flex min-h-10 items-center gap-2 border-b border-base-300 px-3 py-2">
          {traceId && (
            <a className="btn btn-primary btn-xs" href={traceHref(traceId, row, project, { span: true })} onClick={onLinkClick}>
              Open trace
            </a>
          )}
          {issue && <IssueLink identity={issue} project={project} />}
          {traceId && <span className="text-muted truncate font-mono text-[11px]">{traceId}</span>}
        </div>
      )}
      <Section title="Fields">
        <KeyValues entries={cols} field={(k) => (k === 'ts' ? null : k)} onFilter={onFilter} />
      </Section>
      <Section title="Attributes">
        <KeyValues entries={attributes} field={attrField('attr')} onFilter={onFilter} empty="No attributes." />
      </Section>
      <Section title="Resource">
        <KeyValues entries={objectEntries(row.resource)} field={attrField('res')} onFilter={onFilter} empty="No resource attributes." />
      </Section>
      {events.length > 0 && (
        <Section title={`Events (${events.length})`}>
          <EventList events={events} />
        </Section>
      )}
      <RawJson value={row} />
    </Drawer>
  )
}
