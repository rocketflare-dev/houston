// The CLI's filter syntax ↔ the AST (shared so the CLI, its tests and the docs agree with the app's field rules).
//   field=value    eq          field=a,b      in            field="a,b"   eq, quoted (JSON string: commas, spaces)
//   field!=value   neq         field!=a,b     not_in
//   field>n  field>=n  field<n  field<=n                     (numbers, or RFC3339 times on ts)
//   field~text     contains (case-insensitive)               field^prefix  starts_with
//   field?         exists                                    field!?       absent
// Fields are the signal's columns or attr.<key> / res.<key>; promoted keys (attr.http.route) become their column, as
// everywhere else. Values follow the field: numbers on number columns, `42` / `true` / `"42"` on attributes (like the
// Explorer's value box). duration_ns takes units too: `duration_ns>250ms`.
import { AGG_FNS, COLUMNS, DEFAULT_LIMIT, DURATION_RE, durationMs, MAX_WINDOW_MS, parseField, checkFilter, type AggFn, type Filter, type Op, type QueryInput, type Signal, type TimeRange } from './ast.ts'
import { fieldKind } from './fields.ts'
import { parseValueInput } from './url.ts'

export class CliSyntaxError extends Error {}

const FIELD = '[A-Za-z0-9_][A-Za-z0-9_.\\-/:@]*'
const FILTER_RE = new RegExp(`^(${FIELD})(!=|>=|<=|!\\?|=|>|<|~|\\^|\\?)([\\s\\S]*)$`)
const OP_OF: Record<string, Op> = { '=': 'eq', '!=': 'neq', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte', '~': 'contains', '^': 'starts_with', '?': 'exists', '!?': 'exists' }

/** Whether an argument is a filter (has an operator after a field name), not a free word. */
export const isFilterArg = (arg: string) => FILTER_RE.test(arg)

const NS: Record<string, number> = { ns: 1, us: 1e3, µs: 1e3, ms: 1e6, s: 1e9, m: 60e9, h: 3600e9 }
/** `250ms` → 250000000 (ns); plain numbers stay ns. */
function durationNs(text: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ns|us|µs|ms|s|m|h)?\s*$/.exec(text)
  return m ? Number(m[1]) * NS[m[2] ?? 'ns'] : null
}

function unknownField(signal: Signal, field: string): CliSyntaxError {
  return new CliSyntaxError(`unknown field "${field}" for ${signal}: use a column (${Object.keys(COLUMNS[signal]).join(', ')}) or attr.<key> / res.<key>`)
}

/** One `field<op>value` argument as a filter. Throws CliSyntaxError with the reason. */
export function parseFilterArg(signal: Signal, arg: string): Filter {
  const m = FILTER_RE.exec(arg)
  if (!m) throw new CliSyntaxError(`"${arg}" is not a filter: write field=value, field!=value, field>n, field~text, field^prefix or field?`)
  const [, field, sym, text] = m
  const ref = parseField(signal, field)
  if (!ref) throw unknownField(signal, field)
  const kind = fieldKind(signal, field)!
  let op = OP_OF[sym]
  let value: Filter['value']
  if (op === 'exists') {
    if (text !== '') throw new CliSyntaxError(`"${arg}": ${sym} takes no value`)
    value = sym === '!?' ? false : undefined
  } else {
    const quoted = /^".*"$/s.test(text.trim())
    if (quoted && (kind === 'string' || kind === 'json')) {
      try {
        value = JSON.parse(text.trim()) as string
      } catch {
        throw new CliSyntaxError(`"${arg}": the quoted value isn't a valid JSON string`)
      }
    } else {
      const list = !quoted && text.includes(',') && (op === 'eq' || op === 'neq')
      if (list) op = op === 'eq' ? 'in' : 'not_in'
      if (ref.kind === 'column' && ref.name === 'duration_ns') {
        const parts = (list ? text.split(',') : [text]).map(durationNs)
        if (parts.some((p) => p === null)) throw new CliSyntaxError(`"${arg}": duration_ns takes a number of ns or a duration like 250ms, 1.5s`)
        value = list ? (parts as number[]) : parts[0]!
      } else {
        const v = parseValueInput(text, kind, op)
        if (v === null) throw new CliSyntaxError(`"${arg}": ${field} takes ${kind === 'number' ? 'a number' : kind === 'bool' ? 'true or false' : kind === 'timestamp' ? 'an RFC3339 time with Z' : 'a value'}`)
        value = v
      }
    }
  }
  const f: Filter = value === undefined ? { field, op } : { field, op, value }
  const err = checkFilter(ref, f)
  if (err) throw new CliSyntaxError(`"${arg}": ${err}`)
  return f
}

export const parseFilters = (signal: Signal, args: readonly string[]): Filter[] => args.map((a) => parseFilterArg(signal, a))

const SYM: Partial<Record<Op, string>> = { eq: '=', neq: '!=', in: '=', not_in: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=', contains: '~', starts_with: '^' }

/** A filter in the CLI's syntax (what `ask` prints), quoted for a shell when it needs it. */
export function formatFilter(f: Filter): string {
  if (f.op === 'exists') return shellQuote(`${f.field}${f.value === false ? '!?' : '?'}`)
  const attr = /^(attr|res)\./.test(f.field)
  const one = (v: string | number | boolean) => {
    if (typeof v !== 'string') return String(v)
    // a string that would read as something else (a number or boolean on an attribute, or a list) is JSON-quoted
    const ambiguous = v.includes(',') || v !== v.trim() || v === '' || /^".*"$/s.test(v) || (attr && (/^-?\d+(\.\d+)?$/.test(v) || v === 'true' || v === 'false'))
    return ambiguous && f.op !== 'in' && f.op !== 'not_in' ? JSON.stringify(v) : v
  }
  const value = Array.isArray(f.value) ? f.value.map(one).join(',') : one(f.value as string | number | boolean)
  return shellQuote(`${f.field}${SYM[f.op]}${value}`)
}

/** Single-quotes an argument for sh when it has anything a shell would touch. */
export const shellQuote = (s: string) => (/^[A-Za-z0-9_.\-/:@=,+%]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** `--since 15m`, or `--from` / `--to` (epoch ms, an ISO time, or a duration ago like `2h`). Default the last 15 minutes. */
export function parseTimeRange(opts: { since?: string; from?: string; to?: string }, now = Date.now()): TimeRange {
  if (opts.since && (opts.from || opts.to)) throw new CliSyntaxError('use --since or --from/--to, not both')
  if (opts.since) {
    if (!DURATION_RE.test(opts.since) || !(durationMs(opts.since) > 0) || durationMs(opts.since) > MAX_WINDOW_MS) throw new CliSyntaxError(`--since ${opts.since}: a duration like 15m, 2h, 7d (at most 30d)`)
    return { last: opts.since }
  }
  if (!opts.from && !opts.to) return { last: '15m' }
  const at = (v: string, name: string) => {
    const t = /^\d{10,}$/.test(v) ? Number(v) : DURATION_RE.test(v) ? now - durationMs(v) : Date.parse(v)
    if (!Number.isFinite(t)) throw new CliSyntaxError(`${name} ${v}: epoch ms, an ISO time (2026-01-02T15:04:05Z) or a duration ago (2h)`)
    return t
  }
  const to = opts.to ? at(opts.to, '--to') : now
  const from = opts.from ? at(opts.from, '--from') : to - 15 * 60_000
  if (to <= from) throw new CliSyntaxError('--to must be after --from')
  if (to - from > MAX_WINDOW_MS) throw new CliSyntaxError('the window is longer than 30 days')
  return { from, to }
}

/** `p95:duration_ns`, `count`, `count_distinct:trace_id` → the AST's agg. */
export function parseAgg(signal: Signal, s: string): { fn: AggFn; field?: string } {
  const i = s.indexOf(':')
  const fn = (i < 0 ? s : s.slice(0, i)) as AggFn
  const field = i < 0 ? undefined : s.slice(i + 1)
  if (!AGG_FNS.includes(fn)) throw new CliSyntaxError(`"${fn}" is not an aggregate: ${AGG_FNS.join(', ')}`)
  if (field !== undefined && !parseField(signal, field)) throw unknownField(signal, field)
  return field ? { fn, field } : { fn }
}

/** One of a flag's fixed values. */
export function oneOf<T extends string>(flag: string, v: string, of: readonly T[]): T {
  if (!(of as readonly string[]).includes(v)) throw new CliSyntaxError(`${flag} ${v}: ${of.join(', ')}`)
  return v as T
}

/** A comma list of fields (`--by service,http_route`), each checked. */
export function parseFieldList(signal: Signal, s: string | undefined): string[] {
  if (!s) return []
  const list = s.split(',').map((x) => x.trim()).filter(Boolean)
  for (const f of list) if (!parseField(signal, f)) throw unknownField(signal, f)
  return list
}

/** The `houston` command that runs a query (what `ask` prints), e.g. `houston agg p95:duration_ns 'http_status>=500' --signal spans --since 1h --by service`. */
export function cliCommand(q: QueryInput): string {
  const signal = q.signal
  const parts = ['houston']
  if (q.agg) {
    parts.push(q.agg.fn === 'count' && !q.agg.field ? 'count' : 'agg', ...(q.agg.fn === 'count' && !q.agg.field ? [] : [q.agg.field ? `${q.agg.fn}:${q.agg.field}` : q.agg.fn]))
  } else parts.push(signal)
  for (const f of q.filters ?? []) parts.push(formatFilter(f))
  if (q.agg && signal !== 'logs') parts.push('--signal', signal)
  if (q.search) parts.push('--search', shellQuote(q.search))
  const r = q.timeRange
  if ('last' in r) parts.push('--since', r.last)
  else parts.push('--from', new Date(r.from).toISOString(), '--to', new Date(r.to).toISOString())
  if (q.groupBy?.length) parts.push('--by', q.groupBy.join(','))
  if (q.limit !== undefined && q.limit !== DEFAULT_LIMIT) parts.push('--limit', String(q.limit))
  return parts.join(' ')
}
