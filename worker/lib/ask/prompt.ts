// What the model sees for a question: the fields it may use (with types and promoted aliases), the top values of a
// few key fields, attribute keys seen recently, now and the user's zone, the current query, and the build_query tool
// (its JSON Schema derived from the AST's zod schema). Nothing about the project, the user or the server.
import { z } from 'zod'
import { AGG_FNS, COLUMNS, DURATION_RE, OPS, queryObject, type QueryInput, type TimeRange } from '../../../shared/query/ast'
import { ALIASES } from '../../../shared/otlp/semconv'
import type { ChatMessage, Tool } from '../model'

export type AskSignal = 'logs' | 'spans'
export const ASK_SIGNALS: readonly AskSignal[] = ['logs', 'spans']

export type FacetHint = { signal: AskSignal; field: string; values: { value: unknown; count: number }[] }
export type KeysHint = { signal: AskSignal; keys: string[] }

export type PromptInput = {
  question: string
  /** the page's signal; absent = the model picks */
  signal?: AskSignal
  /** the query on screen, so a question can refine it */
  current?: QueryInput
  /** the page's range, when there's no current query */
  timeRange?: TimeRange
  now: number
  timeZone: string
  facets: FacetHint[]
  keys: KeysHint[]
}

/** Key fields whose top values go into the prompt, per signal. */
export const FACET_FIELDS: Record<AskSignal, string[]> = {
  logs: ['service', 'severity', 'event_name', 'http_route', 'http_status', 'env'],
  spans: ['service', 'status', 'http_route', 'name', 'env'],
}
const FACET_VALUES = 12
const MAX_KEYS = 60

// --- the tool ---

export const TOOL_NAME = 'build_query'

/** Absolute times as ISO 8601 strings with an offset (models get epoch arithmetic wrong); converted before validation. */
const toolTimeRange = z.union([
  z.object({ last: z.string().regex(DURATION_RE).describe('relative to now: a number and s, m, h or d, e.g. 15m, 1h, 24h, 7d') }).strict(),
  z.object({ from: z.string().describe('ISO 8601 with offset, e.g. 2026-01-02T09:00:00+01:00'), to: z.string().describe('ISO 8601 with offset; exclusive') }).strict(),
])

/**
 * build_query's arguments: the AST's fields as the Explorer uses them (logs or spans; no limit or order), plus a line
 * saying what it shows. Every property is required, with an explicit "none" (`[]`, `''`, `null`): models skip optional
 * ones they should have set. tidyArgs drops the nones before querySchema validates.
 */
export const buildQueryArgs = z
  .object({
    signal: z.enum(ASK_SIGNALS as [AskSignal, AskSignal]).describe('logs: log records; spans: trace spans (requests, latency, durations)'),
    timeRange: toolTimeRange,
    filters: queryObject.shape.filters.unwrap().describe('all must match (AND); [] for none'),
    search: queryObject.shape.search.unwrap().describe("case-insensitive substring of the log body (logs) or span name (spans); '' for none"),
    agg: queryObject.shape.agg.unwrap().nullable().describe('aggregate instead of listing events: count, count_distinct, avg/min/max/sum or p50/p90/p95/p99 of a numeric field, error_ratio; null to list events'),
    groupBy: queryObject.shape.groupBy.unwrap().describe('fields to group the aggregate by ("by X", "per X"); needs agg; [] for none'),
    explanation: z.string().max(200).describe('one short sentence saying what the query shows'),
    unanswerable: z.string().max(200).nullable().describe("null, unless the question can't be answered from these logs and spans: then one short sentence saying why"),
  })
  .strict()

/** JSON Schema of the tool's parameters, trimmed of what only adds noise for a model. */
export function toolSchema(): Record<string, unknown> {
  const s = z.toJSONSchema(buildQueryArgs, { io: 'input' }) as Record<string, unknown>
  delete s.$schema
  return strip(s) as Record<string, unknown>
}

const strip = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(strip)
  if (!v || typeof v !== 'object') return v
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => k !== 'pattern' && k !== 'default')
      .map(([k, x]) => [k, strip(x)]),
  )
}

export const buildQueryTool = (): Tool => ({
  name: TOOL_NAME,
  description: 'Build the telemetry query that answers the question. Always call this, exactly once.',
  parameters: toolSchema(),
})

// --- the prompt ---

/** What each column holds, where the name alone doesn't say. */
const NOTES: Record<string, string> = {
  ts: 'event time',
  severity: 'TRACE, DEBUG, INFO, WARN, ERROR, FATAL or UNSPECIFIED (uppercase)',
  severity_number: '1-24; ERROR is 17-20, FATAL 21-24',
  body: 'the log message',
  event_name: 'set on events only (order.placed, deployment.finished): a named occurrence; absent on plain logs',
  status: 'UNSET, OK or ERROR (uppercase)',
  kind: 'SERVER, CLIENT, INTERNAL, PRODUCER, CONSUMER or UNSPECIFIED',
  duration_ns: 'nanoseconds: 1 ms = 1000000, 1 s = 1000000000',
  parent_span_id: 'absent on root spans (exists false)',
  http_status: 'HTTP response status code, a number',
  http_method: 'GET, POST, …',
  http_route: 'route template, e.g. /api/users/:id',
  env: 'deployment environment',
}

function fieldLines(signal: AskSignal): string {
  return Object.entries(COLUMNS[signal])
    .map(([f, kind]) => `- ${f} (${kind})${NOTES[f] ? ': ' + NOTES[f] : ''}`)
    .join('\n')
}

/** Promoted attribute names and the column to use instead. */
function aliasLines(): string {
  const all = [...Object.entries(ALIASES.resource).map(([k, c]) => [`res.${k}`, c]), ...Object.entries(ALIASES.attributes).map(([k, c]) => [`attr.${k}`, c])]
  return all.map(([k, c]) => `${k} → ${c}`).join(', ')
}

const fmtValue = (v: unknown) => (typeof v === 'string' ? JSON.stringify(v) : String(v))

/** Local wall-clock time in a zone, as `2026-01-02 09:00 (Europe/Dublin, UTC+01:00)`. */
export function localTime(now: number, timeZone: string): string {
  const tz = validZone(timeZone)
  const d = new Date(now)
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'long', hourCycle: 'h23' }).formatToParts(d).map((p) => [p.type, p.value]))
  const off = offsetMinutes(now, tz)
  const sign = off < 0 ? '-' : '+'
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')
  const mm = String(Math.abs(off) % 60).padStart(2, '0')
  return `${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${tz}, UTC${sign}${hh}:${mm})`
}

export function validZone(tz: string): string {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return tz
  } catch {
    return 'UTC'
  }
}

/** Local midnight `daysAgo` days before `now`, as ISO 8601 with the zone's offset (2026-01-02T00:00:00-05:00). */
export function localMidnight(now: number, timeZone: string, daysAgo: number): string {
  const tz = validZone(timeZone)
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now - daysAgo * 86400_000))
  // the offset at that midnight (DST may differ from now's)
  const off = offsetMinutes(Date.parse(`${ymd}T00:00:00Z`) - offsetMinutes(now, tz) * 60_000, tz)
  const sign = off < 0 ? '-' : '+'
  return `${ymd}T00:00:00${sign}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`
}

function offsetMinutes(now: number, tz: string): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(now)).map((x) => [x.type, x.value]))
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute))
  return Math.round((asUtc - Math.floor(now / 60_000) * 60_000) / 60_000)
}

export function buildMessages(input: PromptInput): ChatMessage[] {
  const signals = input.signal ? [input.signal] : ASK_SIGNALS
  const sections: string[] = []
  sections.push(
    `You turn a question about an application's telemetry into a query. Answer only by calling the ${TOOL_NAME} tool, exactly once. Never write SQL or prose instead.`,
  )
  for (const s of signals) sections.push(`Fields of ${s}:\n${fieldLines(s)}`)
  sections.push(
    [
      'Attributes: attr.<key> reads an event attribute, res.<key> a resource attribute (e.g. attr.user.id, res.k8s.pod.name). Use a column when there is one.',
      `These attributes are columns, use the column: ${aliasLines()}.`,
    ].join('\n'),
  )
  for (const k of input.keys.filter((k) => signals.includes(k.signal) && k.keys.length)) sections.push(`Attribute keys seen recently in ${k.signal}: ${k.keys.slice(0, MAX_KEYS).join(', ')}`)
  const facets = input.facets.filter((f) => signals.includes(f.signal) && f.values.length)
  if (facets.length)
    sections.push(
      'Top values recently (value ×count); match their spelling and case:\n' +
        facets.map((f) => `- ${f.signal}.${f.field}: ${f.values.slice(0, FACET_VALUES).map((v) => `${fmtValue(v.value)} ×${v.count}`).join(', ')}`).join('\n'),
    )
  sections.push(
    [
      'Rules:',
      `- ops: ${OPS.join(', ')}. in/not_in take a list; exists takes true (present) or false (absent); contains/starts_with are for strings. Numbers are JSON numbers, not strings.`,
      '- "errors": logs severity in ["ERROR","FATAL"]; spans status eq "ERROR". "server errors" / 5xx: http_status gte 500. "slower than X": duration_ns gt X; "faster than X": duration_ns lt X.',
      `- agg fns: ${AGG_FNS.join(', ')}. count and error_ratio take no field; avg/min/max/sum/p50/p90/p95/p99 need a numeric field (latency: duration_ns on spans). groupBy (at most 3 fields) needs agg.`,
      '- "how many", "count", "rate", "top", "slowest", "per", "by" ask for an aggregate; otherwise list events (no agg).',
      '- Latency, duration and percentiles are on spans.',
      '- search is free text in the log body or span name; prefer a field filter when a field fits.',
      '- explanation: one short plain sentence.',
      '- unanswerable: null for any question about these logs or spans, even a vague one. Only when it has nothing to do with them, or needs data no field holds (metrics, billing, code), give a short reason; the rest of the query is then ignored.',
    ].join('\n'),
  )
  sections.push(
    [
      `Now: ${new Date(input.now).toISOString()} (UTC); the user's local time is ${localTime(input.now, input.timeZone)}.`,
      `- Today began ${localMidnight(input.now, input.timeZone, 0)}; yesterday began ${localMidnight(input.now, input.timeZone, 1)}. Build clock times from these (same date and offset).`,
      '- "last N minutes/hours/days" → timeRange {"last": "Nm"/"Nh"/"Nd"}. A clock time or day ("since 9am", "yesterday") → {"from", "to"} as ISO 8601 with the user\'s offset; "since …" ends now. At most 30 days.',
      `- No time mentioned: ${JSON.stringify(toolRange(input.current?.timeRange ?? input.timeRange ?? { last: '1h' }))}.`,
    ].join('\n'),
  )
  if (input.current)
    sections.push(
      `The query on screen now:\n${JSON.stringify(compactCurrent(input.current))}\nIf the question refines it ("only errors", "by route", "just checkout", "last day instead"), keep its parts and change only what is asked. If it asks something new, start fresh.`,
    )
  sections.push(
    [
      'Examples:',
      'Q: errors from checkout in the last 30 minutes → {"signal":"logs","timeRange":{"last":"30m"},"filters":[{"field":"service","op":"eq","value":"checkout"},{"field":"severity","op":"in","value":["ERROR","FATAL"]}],"explanation":"Error logs from checkout in the last 30 minutes.","unanswerable":null}',
      'Q: p95 latency by route → {"signal":"spans","timeRange":{"last":"1h"},"filters":[],"agg":{"fn":"p95","field":"duration_ns"},"groupBy":["http_route"],"explanation":"95th percentile span duration per route.","unanswerable":null}',
    ].join('\n'),
  )
  return [
    { role: 'system', content: sections.join('\n\n') },
    { role: 'user', content: input.question },
  ]
}

/** A range as the tool takes it: absolute ends as ISO strings. */
const toolRange = (r: TimeRange) => ('last' in r ? r : { from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString() })

/** The current query as tool arguments: without what the tool doesn't set (limit, order) or an empty search. */
function compactCurrent(q: QueryInput): Record<string, unknown> {
  const { limit: _limit, orderBy: _orderBy, ...rest } = q
  return Object.fromEntries(Object.entries({ ...rest, timeRange: toolRange(q.timeRange) }).filter(([, v]) => v !== undefined && v !== ''))
}
