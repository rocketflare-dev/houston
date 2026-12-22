import { formatMs } from '../../shared/format'
import type { TraceEvent } from '../../shared/trace-events'
import { attrField, KeyValues, objectEntries, type FilterAction } from './Detail'

/** Events in time order: when (from the start their offsets count from), name, message and attributes. */
export function EventList({ events, onFilter }: { events: TraceEvent[]; onFilter?: FilterAction }) {
  if (!events.length) return <p className="text-muted px-3 py-1">No events.</p>
  return (
    <ol className="flex flex-col gap-2">
      {events.map((e, i) => (
        <li key={i} className="flex flex-col gap-0.5">
          <span className="flex gap-2 px-3 font-mono text-[12px]">
            <span className="text-muted flex-none">+{formatMs(e.offset)}</span>
            <span className={`break-all ${e.error ? 'tone-error font-semibold' : ''}`}>
              {e.name}
              {e.error && <span className="sr-only"> (error)</span>}
            </span>
          </span>
          {e.message && <p className="px-3 text-[12px] break-words">{e.message}</p>}
          {/* only a log event's attributes are searchable as fields */}
          {objectEntries(e.attributes).length > 0 && <KeyValues entries={objectEntries(e.attributes)} {...(e.source === 'log' && { field: attrField('attr'), onFilter })} />}
        </li>
      ))}
    </ol>
  )
}
