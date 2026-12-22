// Results table columns (Explorer, Traces, Tail): the spec (a list of field ids), the defaults per signal, cell values, the
// attribute summary, and the stored form (localStorage `hs:columns`, saved queries, `?cols=`), read defensively.
import { canonicalField, parseField, type Signal } from './query/ast.ts'

export type TableSignal = Extract<Signal, 'logs' | 'spans'>

/** The trailing column that summarises a row's attributes as `key=value` pairs. */
export const ATTRS = '@attrs'

/** The request's path: an attribute, not a promoted column (`http_route` is the template). */
export const PATH = 'attr.url.path'

/** The domain asked for (server spans) or called (client spans). Not `host`, the machine that sent the row. */
export const DOMAIN = 'attr.server.address'

export const MAX_COLUMNS = 20

export const DEFAULT_COLUMNS: Record<TableSignal, readonly string[]> = {
  logs: ['ts', 'severity', 'service', 'http_method', 'http_route', 'http_status', 'event_name', 'body', ATTRS],
  spans: ['ts', 'service', 'name', 'http_method', 'http_route', DOMAIN, PATH, 'http_status', 'duration_ns', 'status', ATTRS],
}

/** Default columns that step aside when no row on screen has a value for them. */
const HIDE_WHEN_EMPTY = new Set(['http_method', 'http_route', DOMAIN, PATH, 'http_status', 'event_name', ATTRS])

/** The canonical id for a column of the signal (`attr.http.route` → `http_route`), or null when it isn't one. */
export function columnId(signal: TableSignal, id: unknown): string | null {
  if (typeof id !== 'string' || id.length > 140) return null
  if (id === ATTRS) return ATTRS
  if (!parseField(signal, id)) return null
  return canonicalField(signal, id)
}

/** A clean column list (valid, canonical, no duplicates, ≤ 20), or null when `v` isn't a list or nothing survives. */
export function cleanColumns(signal: TableSignal, v: unknown): string[] | null {
  if (!Array.isArray(v)) return null
  const out: string[] = []
  for (const x of v) {
    const id = columnId(signal, x)
    if (id && !out.includes(id)) out.push(id)
    if (out.length === MAX_COLUMNS) break
  }
  return out.length ? out : null
}

export const sameColumns = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])
export const isDefaultColumns = (signal: TableSignal, cols: readonly string[]) => sameColumns(cols, DEFAULT_COLUMNS[signal])

export type StoredColumns = Record<TableSignal, string[]>

/** localStorage key of the column choices. */
export const COLUMNS_KEY = 'hs:columns'

/** A signal on its defaults is left out, so it follows them when they change. */
export const storeColumns = (c: StoredColumns) =>
  JSON.stringify({ v: 2, ...(!isDefaultColumns('logs', c.logs) && { logs: c.logs }), ...(!isDefaultColumns('spans', c.spans) && { spans: c.spans }) })

/** v1 stored both signals on any edit, defaults included: its spans defaults read as "no choice made". */
const V1_SPANS = ['ts', 'service', 'name', 'http_method', 'http_route', 'http_status', 'duration_ns', 'status', ATTRS]

/** The stored choices; each signal falls back to its defaults on a missing, old or broken value. */
export function parseStoredColumns(raw: string | null | undefined): StoredColumns {
  let o: { v?: unknown; logs?: unknown; spans?: unknown } = {}
  try {
    const p = raw ? JSON.parse(raw) : null
    if (p && typeof p === 'object' && (p.v === 1 || p.v === 2)) o = p
  } catch {
    // fall through to the defaults
  }
  const spans = cleanColumns('spans', o.spans)
  return {
    logs: cleanColumns('logs', o.logs) ?? [...DEFAULT_COLUMNS.logs],
    spans: spans && !(o.v === 1 && sameColumns(spans, V1_SPANS)) ? spans : [...DEFAULT_COLUMNS.spans],
  }
}

/** Column widths a user dragged, px by column id; a column without one keeps its own sizing. */
export type ColumnWidths = Record<TableSignal, Record<string, number>>

/** localStorage key of the widths (a matter of screen, so never in the URL or a saved query). */
export const WIDTHS_KEY = 'hs:column-widths'
export const MIN_WIDTH = 40
export const MAX_WIDTH = 1600
export const clampWidth = (px: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, px)))

export const storeWidths = (w: ColumnWidths) => JSON.stringify({ v: 1, logs: w.logs, spans: w.spans })

/** The stored widths; unknown columns and anything but a finite number are dropped. */
export function parseStoredWidths(raw: string | null | undefined): ColumnWidths {
  let o: Record<string, unknown> | null = null
  try {
    o = raw ? JSON.parse(raw) : null
  } catch {
    // none
  }
  const clean = (signal: TableSignal) => {
    const w = o?.v === 1 ? o[signal] : null
    if (!w || typeof w !== 'object') return {}
    return Object.fromEntries(Object.entries(w).flatMap(([id, px]) => (columnId(signal, id) === id && Number.isFinite(px) ? [[id, clampWidth(px as number)]] : [])))
  }
  return { logs: clean('logs'), spans: clean('spans') }
}

/** `?cols=a,b,c` ⇄ a list (ids never contain a comma: `KEY_RE`). */
export const colsParam = (cols: readonly string[]) => cols.join(',')
export const parseColsParam = (signal: TableSignal, v: string | null) => (v ? cleanColumns(signal, v.split(',')) : null)

const asObject = (v: unknown): Record<string, unknown> | null => {
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return null
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/** A row's value for a column id (undefined for ATTRS: it has its own summary). */
export function cellValue(row: Record<string, unknown>, id: string): unknown {
  if (id.startsWith('attr.')) return asObject(row.attributes)?.[id.slice(5)]
  if (id.startsWith('res.')) return asObject(row.resource)?.[id.slice(4)]
  if (id === ATTRS) return undefined
  return row[id]
}

const present = (v: unknown) => v !== undefined && v !== null && v !== ''

/** Attribute keys that have their own column (the summary leaves them out). */
export const shownKeys = (cols: readonly string[]) => new Set(cols.filter((id) => id.startsWith('attr.')).map((id) => id.slice(5)))

/** The columns to draw: `cols` minus defaults that no row has a value for (columns a user added always show). */
export function visibleColumns(cols: readonly string[], rows: readonly Record<string, unknown>[]): string[] {
  const skip = shownKeys(cols)
  return cols.filter((id) => {
    if (!HIDE_WHEN_EMPTY.has(id)) return true
    if (id === ATTRS) return rows.some((r) => !!attrSummary(r, { skip }))
    return rows.some((r) => present(cellValue(r, id)))
  })
}

const valueText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v))

/**
 * A row's attributes as `key=value key=value`, sorted, capped at `max` characters (the cell truncates further; the
 * drawer has the full set). Keys shown as their own `attr.` column are left out.
 */
export function attrSummary(row: Record<string, unknown>, opts: { skip?: ReadonlySet<string>; max?: number } = {}): string {
  const o = asObject(row.attributes)
  if (!o) return ''
  const max = opts.max ?? 400
  let s = ''
  for (const k of Object.keys(o).sort()) {
    if (opts.skip?.has(k) || o[k] === undefined || o[k] === null) continue
    s += (s ? ' ' : '') + k + '=' + valueText(o[k])
    if (s.length >= max) return s.slice(0, max)
  }
  return s
}

const LABELS: Record<string, string> = {
  ts: 'Time',
  severity: 'Severity',
  service: 'Service',
  http_method: 'Method',
  http_route: 'Route',
  [DOMAIN]: 'Domain',
  [PATH]: 'Path',
  event_name: 'Event',
  body: 'Message',
  name: 'Name',
  duration_ns: 'Duration',
  status: 'Status',
  [ATTRS]: 'Attributes',
}

/** Header text: friendly names for the usual columns, the field id otherwise. Spans have their own Status, so HTTP. */
export const columnLabel = (signal: TableSignal, id: string) => (id === 'http_status' ? (signal === 'spans' ? 'HTTP' : 'Status') : (LABELS[id] ?? id))

/** What the editor offers to add: ATTRS, then the signal's columns and keys seen (`fieldOptions`), minus those shown. */
export const addableColumns = (signal: TableSignal, options: readonly string[], cols: readonly string[]) =>
  [ATTRS, ...options].map((o) => columnId(signal, o)).filter((o, i, a): o is string => !!o && !cols.includes(o) && a.indexOf(o) === i)

/** Moves the column at `i` by `d` (−1 up, +1 down); out-of-range moves leave the list as it is. */
export function moveColumn(cols: readonly string[], i: number, d: -1 | 1): string[] {
  const j = i + d
  if (i < 0 || i >= cols.length || j < 0 || j >= cols.length) return [...cols]
  const next = [...cols]
  ;[next[i], next[j]] = [next[j], next[i]]
  return next
}
