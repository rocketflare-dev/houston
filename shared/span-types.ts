// What kind of work a span is (database, gen AI, HTTP in/out, queue, scheduled, RPC, internal), read from OTel semconv
// attributes and the span kind. Pure, so the SPA's waterfall and the CLI's text waterfall agree.
import { formatCount, formatDuration } from './format.ts'
import { isSqlText, QUERY_HASH, QUERY_HASH_RE, SQL_TEXT_KEYS } from './sql-keys.ts'

export type SpanCategory = 'db' | 'ai' | 'http-server' | 'http-client' | 'messaging' | 'scheduled' | 'rpc' | 'internal'

/** Legend order. */
export const SPAN_CATEGORIES: readonly SpanCategory[] = ['http-server', 'http-client', 'db', 'ai', 'messaging', 'scheduled', 'rpc', 'internal']

/** `label` names it in tooltips and the drawer, `short` in the legend, `mark` is the CLI's one-character column. */
export const CATEGORY_INFO: Record<SpanCategory, { label: string; short: string; mark: string }> = {
  db: { label: 'Database', short: 'DB', mark: 'D' },
  ai: { label: 'Gen AI', short: 'AI', mark: 'A' },
  'http-server': { label: 'HTTP server', short: 'HTTP in', mark: 'H' },
  'http-client': { label: 'HTTP client', short: 'HTTP out', mark: '→' },
  messaging: { label: 'Queue', short: 'Queue', mark: 'Q' },
  scheduled: { label: 'Scheduled', short: 'Cron', mark: 'C' },
  rpc: { label: 'RPC', short: 'RPC', mark: 'R' },
  internal: { label: 'Internal', short: 'Internal', mark: '·' },
}

/** The CSS colour of a category (`--span-*` in src/theme.css). */
export const categoryVar = (c: SpanCategory) => `var(--span-${c})`

type SpanRow = Record<string, unknown>

const attrsOf = (row: SpanRow): Record<string, unknown> => (row.attributes && typeof row.attributes === 'object' && !Array.isArray(row.attributes) ? (row.attributes as Record<string, unknown>) : {})
const present = (v: unknown) => v !== undefined && v !== null && v !== ''
const CRON_NAME = /^(cron|scheduled|schedule|timer)\b/i

/**
 * The category, first match wins: `db.system.name` / `db.system` → db; any `gen_ai.*` → ai; SERVER with HTTP →
 * http-server; CLIENT with HTTP or `url.*` → http-client; `messaging.*`, CONSUMER or PRODUCER → messaging;
 * `faas.trigger=timer`, `faas.cron`, a `cloudflare.*` cron marker, or a root non-HTTP SERVER/INTERNAL span named
 * `cron …` → scheduled; `rpc.*` → rpc; else internal. HTTP is the promoted `http_*` columns or any `http.*` key.
 */
export function spanCategory(row: SpanRow): SpanCategory {
  const a = attrsOf(row)
  const keys = Object.keys(a)
  const has = (prefix: string) => keys.some((k) => k.startsWith(prefix) && present(a[k]))
  const kind = String(row.kind ?? '').toUpperCase()
  if (present(a['db.system.name']) || present(a['db.system'])) return 'db'
  if (has('gen_ai.')) return 'ai'
  const http = present(row.http_method) || present(row.http_route) || present(row.http_status) || has('http.')
  if (kind === 'SERVER' && http) return 'http-server'
  if (kind === 'CLIENT' && (http || has('url.'))) return 'http-client'
  if (has('messaging.') || kind === 'CONSUMER' || kind === 'PRODUCER') return 'messaging'
  const trigger = String(a['faas.trigger'] ?? '').toLowerCase()
  const cfHandler = String(a['cloudflare.handler_type'] ?? a['cloudflare.trigger'] ?? '').toLowerCase()
  if (trigger === 'timer' || present(a['faas.cron']) || present(a['cloudflare.cron']) || cfHandler === 'scheduled' || cfHandler === 'cron') return 'scheduled'
  if (!present(row.parent_span_id) && !http && (kind === 'SERVER' || kind === 'INTERNAL') && CRON_NAME.test(String(row.name ?? ''))) return 'scheduled'
  if (has('rpc.')) return 'rpc'
  return 'internal'
}

/** What a span name like `GET` leaves out: its route, else its URL path (when the name doesn't already say it). */
export function spanTarget(row: SpanRow): string | null {
  const a = attrsOf(row)
  const t = row.http_route ?? a['url.path'] ?? a['url.full'] ?? a['http.target'] ?? null
  return t == null || String(row.name ?? '').includes(String(t)) ? null : String(t)
}

const str = (v: unknown) => (present(v) ? String(v) : '')
const num = (v: unknown) => (present(v) && Number.isFinite(Number(v)) ? Number(v) : null)

/** `in→out tok`, or one side, or '' when the span carries no usage. */
export function tokenText(row: SpanRow): string {
  const a = attrsOf(row)
  const i = num(a['gen_ai.usage.input_tokens'] ?? a['gen_ai.usage.prompt_tokens'])
  const o = num(a['gen_ai.usage.output_tokens'] ?? a['gen_ai.usage.completion_tokens'])
  if (i == null && o == null) return ''
  return `${i == null ? '?' : formatCount(i)}→${o == null ? '?' : formatCount(o)} tok`
}

/**
 * The muted text after a span's name, per category: db the `db.query.summary` (when the name isn't it), never the
 * SQL; ai the model and tokens; HTTP the route or path and the status; queue the
 * destination and batch size; scheduled the cron expression. Parts the name already says are left out.
 */
export function spanSuffix(row: SpanRow, cat: SpanCategory = spanCategory(row)): { text: string } {
  const a = attrsOf(row)
  const name = String(row.name ?? '')
  const notIn = (s: string) => (s && !name.includes(s) ? s : '')
  const join = (...xs: string[]) => xs.filter(Boolean).join(' · ')
  switch (cat) {
    case 'db':
      return { text: notIn(str(a['db.query.summary'])) }
    case 'ai':
      return { text: join(notIn(str(a['gen_ai.response.model'] ?? a['gen_ai.request.model'])), tokenText(row)) }
    case 'http-server':
    case 'http-client': {
      const target = spanTarget(row) ?? (cat === 'http-client' ? notIn(str(a['server.address'])) : '')
      return { text: [target ?? '', str(row.http_status)].filter(Boolean).join(' ') }
    }
    case 'messaging': {
      const n = num(a['messaging.batch.message_count'])
      return { text: join(notIn(str(a['messaging.destination.name'])), n == null ? '' : `${formatCount(n)} msg${n === 1 ? '' : 's'}`) }
    }
    case 'scheduled':
      return { text: notIn(str(a['faas.cron'] ?? a['cloudflare.cron'])) }
    case 'rpc':
      return { text: notIn([str(a['rpc.service']), str(a['rpc.method'])].filter(Boolean).join('/')) }
    default:
      return { text: '' }
  }
}

/** A span's SQL for a details panel: its text when the span still carries it, else the hash to fetch it by. */
export function spanSql(row: SpanRow): { text: string } | { hash: string } | null {
  const a = attrsOf(row)
  for (const k of SQL_TEXT_KEYS) if (typeof a[k] === 'string' && a[k]) return { text: a[k] }
  const hash = a[QUERY_HASH]
  return typeof hash === 'string' && QUERY_HASH_RE.test(hash) ? { hash } : null
}

export type Chip = { label: string; value: string }

/** The few numbers a type is read for, as chips at the top of the drawer: absent values are left out. */
export function spanChips(row: SpanRow, cat: SpanCategory = spanCategory(row)): Chip[] {
  const a = attrsOf(row)
  const dur = num(row.duration_ns)
  const chips: [string, unknown][] = []
  switch (cat) {
    case 'db': {
      const rows = num(a['db.response.returned_rows'] ?? a['db.rows_affected'])
      chips.push(['rows', rows == null ? null : formatCount(rows)], ['duration', dur == null ? null : formatDuration(dur)], ['server', a['server.address'] ?? a['net.peer.name']], ['system', a['db.system.name'] ?? a['db.system']])
      break
    }
    case 'ai': {
      const finish = a['gen_ai.response.finish_reasons']
      chips.push(
        ['model', a['gen_ai.response.model'] ?? a['gen_ai.request.model']],
        ['provider', a['gen_ai.provider.name'] ?? a['gen_ai.system']],
        ['input', num(a['gen_ai.usage.input_tokens']) == null ? null : `${formatCount(num(a['gen_ai.usage.input_tokens']))} tok`],
        ['output', num(a['gen_ai.usage.output_tokens']) == null ? null : `${formatCount(num(a['gen_ai.usage.output_tokens']))} tok`],
        ['finish', Array.isArray(finish) ? finish.join(', ') : finish],
        ['latency', dur == null ? null : formatDuration(dur)],
      )
      break
    }
    case 'http-server':
    case 'http-client':
      chips.push(['method', row.http_method], ['route', row.http_route ?? a['url.path']], ['status', row.http_status], [cat === 'http-client' ? 'server' : 'client', cat === 'http-client' ? a['server.address'] : a['client.address']])
      break
    case 'messaging':
      chips.push(['queue', a['messaging.destination.name']], ['messages', a['messaging.batch.message_count']], ['system', a['messaging.system']], ['operation', a['messaging.operation.type'] ?? a['messaging.operation']])
      break
    case 'scheduled':
      chips.push(['cron', a['faas.cron'] ?? a['cloudflare.cron']], ['trigger', a['faas.trigger']])
      break
  }
  return chips.filter(([, v]) => present(v)).map(([label, v]) => ({ label, value: String(v) }))
}

const TYPE_KEYS: Record<SpanCategory, RegExp> = {
  db: /^(db\.|houston\.db\.|server\.|network\.peer\.|error\.type$)/,
  ai: /^(gen_ai\.|server\.|error\.type$)/,
  'http-server': /^(http\.|url\.|client\.|server\.|user_agent\.|network\.protocol\.)/,
  'http-client': /^(http\.|url\.|server\.|network\.protocol\.)/,
  messaging: /^messaging\./,
  scheduled: /^(faas\.|cloudflare\.)/,
  rpc: /^(rpc\.|server\.)/,
  internal: /^$/,
}

/** Attributes split into the type's own semconv keys (shown first) and the rest; the SQL has its own block. */
export function splitAttributes(row: SpanRow, cat: SpanCategory = spanCategory(row)): { typed: [string, unknown][]; rest: [string, unknown][] } {
  const entries = Object.entries(attrsOf(row)).sort(([x], [y]) => x.localeCompare(y))
  const re = TYPE_KEYS[cat]
  const typed = cat === 'internal' ? [] : entries.filter(([k]) => re.test(k) && !isSqlText(k))
  return { typed, rest: entries.filter(([k]) => !(cat !== 'internal' && re.test(k))) }
}

export type CategoryShare = { category: SpanCategory; count: number; /** ms of the trace with at least one such span running */ ms: number; /** ms / the trace's total */ share: number }

/**
 * Per category present: how many spans and how much of the trace's time they cover (overlapping spans of one
 * category count once, so parallel queries don't add up past the wall clock). Largest first, then legend order.
 */
export function categoryBreakdown(rows: readonly { span: SpanRow; offset: number; duration: number }[], total: number): CategoryShare[] {
  const by = new Map<SpanCategory, [number, number][]>()
  for (const r of rows) {
    const c = spanCategory(r.span)
    ;(by.get(c) ?? by.set(c, []).get(c)!).push([r.offset, r.offset + r.duration])
  }
  const out: CategoryShare[] = []
  for (const [category, iv] of by) {
    const ms = coveredMs(iv)
    out.push({ category, count: iv.length, ms, share: total > 0 ? Math.min(1, ms / total) : 0 })
  }
  return out.sort((x, y) => y.ms - x.ms || SPAN_CATEGORIES.indexOf(x.category) - SPAN_CATEGORIES.indexOf(y.category))
}

/** The length of the union of [start, end] intervals. */
export function coveredMs(iv: readonly [number, number][]): number {
  let sum = 0
  let end = -Infinity
  for (const [s, e] of [...iv].sort((x, y) => x[0] - y[0])) {
    if (e <= end) continue
    sum += e - Math.max(s, end)
    end = e
  }
  return sum
}
