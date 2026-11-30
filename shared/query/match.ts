// The query AST's filters and search evaluated in memory against one flattened row (what ingest sends to the
// stream), for the live tail. Same semantics as the SQL compiler (worker/lib/query/compile.ts), checked by the shared
// fixtures in match.fixtures.ts (unit tests on both sides, and scripts/match-parity.ts against Basin itself):
// - SQL nulls: a comparison with an absent value is false, except neq / not_in (absent counts as not equal) and
//   exists false.
// - json fields (attr./res.) are extracted by the value's type, as json_get_str|float|bool do: a string only as
//   a string; a number, or a string that reads as one (decimal, inf, infinity, nan in any case), as a number;
//   true/false, or the strings "true"/"false", as a boolean. Anything else is absent. NaN equals NaN and orders
//   above every number (ingest stores non-finite doubles as "NaN", "Infinity" strings). A json column over
//   JSON_GET_MAX_BYTES (its JSON text, in UTF-8) reads as absent, as the compiler's guarded reads do.
// - contains and search: case-insensitive substring; starts_with: case-sensitive; strings order by code point
//   (UTF-8 byte order), timestamps by instant.
import { JSON_GET_MAX_BYTES, parseField, SEARCH_COLUMN, type FieldRef, type Filter, type Query } from './ast.ts'

export type Row = Record<string, unknown>
export type Matcher = (row: Row) => boolean

type Scalar = string | number | boolean
type Want = 'string' | 'number' | 'bool'

/** What json_get_float reads in a string (checked against Basin): a plain decimal, no spaces, or inf/infinity/nan. */
const DECIMAL_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
const SPECIAL_RE = /^([+-]?)(inf|infinity|nan)$/i

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const utf8 = new TextEncoder()
const sizes = new WeakMap<object, number>()
/** The json column as an object, or null when absent or over JSON_GET_MAX_BYTES (the SQL reads it as NULL then). */
function doc(row: Row, column: string): Record<string, unknown> | null {
  const o = row[column]
  if (!isObject(o)) return null
  let n = sizes.get(o)
  if (n === undefined) sizes.set(o, (n = utf8.encode(JSON.stringify(o)).length))
  return n <= JSON_GET_MAX_BYTES ? o : null
}

/** A json value as json_get_<want> returns it, or null. */
function extract(v: unknown, want: Want): Scalar | null {
  if (want === 'string') return typeof v === 'string' ? v : null
  if (want === 'bool') return typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : null
  if (typeof v === 'number') return v
  if (typeof v !== 'string') return null
  if (DECIMAL_RE.test(v)) return Number(v)
  const m = SPECIAL_RE.exec(v)
  return !m ? null : m[2].toLowerCase() === 'nan' ? NaN : m[1] === '-' ? -Infinity : Infinity
}

/** RFC3339 Z with the fraction padded to 9 digits: orders as text the way the instants do. */
export function tsKey(s: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(s)
  return m ? `${m[1]}.${(m[2] ?? '').padEnd(9, '0')}Z` : null
}

/** Code point order, which is UTF-8 byte order (plain `<` compares UTF-16 units). */
export function compareText(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a.codePointAt(i)!
    const y = b.codePointAt(i)!
    if (x !== y) return x - y
    if (x > 0xffff) i++
  }
  return a.length - b.length
}

/** Numbers as Basin orders them: NaN equals NaN and sorts above everything. */
const compareNum = (a: number, b: number) => (Number.isNaN(a) ? (Number.isNaN(b) ? 0 : 1) : Number.isNaN(b) ? -1 : a < b ? -1 : a > b ? 1 : 0)
const cmp = (a: Scalar, b: Scalar): number => (typeof a === 'string' ? compareText(a, b as string) : typeof a === 'number' ? compareNum(a, b as number) : a === b ? 0 : 1)
/** Same type and equal (SQL never matches a string to a number here: the extraction already picked the type). */
const same = (a: Scalar, b: Scalar) => typeof a === typeof b && cmp(a, b) === 0
const wantOf = (v: unknown): Want => (typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'bool' : 'string')

/** The field's value as SQL would see it, or null (absent, or not of the wanted type). */
function reader(ref: FieldRef, want: Want): (row: Row) => Scalar | null {
  if (ref.kind === 'json') {
    const { column, key } = ref
    return (row) => {
      const o = doc(row, column)
      return o && Object.hasOwn(o, key) ? extract(o[key], want) : null
    }
  }
  const { name, type } = ref
  if (type === 'timestamp') return (row) => (typeof row[name] === 'string' ? tsKey(row[name] as string) : null)
  return (row) => {
    const v = row[name]
    return typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) ? v : null
  }
}

function filterMatcher(signal: Query['signal'], f: Filter): Matcher {
  const ref = parseField(signal, f.field)
  if (!ref) throw new Error(`unknown field ${f.field}`)
  if (f.op === 'exists') {
    const present = f.value !== false
    if (ref.kind === 'json') {
      const { column, key } = ref
      return (row) => {
        const o = doc(row, column)
        return (o !== null && Object.hasOwn(o, key)) === present
      }
    }
    return (row) => (row[ref.name] !== null && row[ref.name] !== undefined) === present
  }
  const raw = Array.isArray(f.value) ? f.value : [f.value as Scalar]
  const isTs = ref.kind === 'column' && ref.type === 'timestamp'
  const values = raw.map((v) => (isTs ? (tsKey(String(v)) ?? String(v)) : v)) as Scalar[]
  const get = reader(ref, wantOf(raw[0]))
  const v0 = values[0]
  switch (f.op) {
    case 'eq':
      return (row) => {
        const x = get(row)
        return x !== null && same(x, v0)
      }
    case 'neq':
      return (row) => {
        const x = get(row)
        return x === null || !same(x, v0)
      }
    case 'in':
      return (row) => {
        const x = get(row)
        return x !== null && values.some((v) => same(x, v))
      }
    case 'not_in':
      return (row) => {
        const x = get(row)
        return x === null || !values.some((v) => same(x, v))
      }
    case 'contains': {
      const needle = String(v0).toLowerCase()
      return (row) => {
        const x = get(row)
        return typeof x === 'string' && x.toLowerCase().includes(needle)
      }
    }
    case 'starts_with': {
      const prefix = String(v0)
      return (row) => {
        const x = get(row)
        return typeof x === 'string' && x.startsWith(prefix)
      }
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const op = f.op
      return (row) => {
        const x = get(row)
        if (x === null || typeof x !== typeof v0) return false
        const c = cmp(x, v0)
        return op === 'gt' ? c > 0 : op === 'gte' ? c >= 0 : op === 'lt' ? c < 0 : c <= 0
      }
    }
  }
}

/** One function for a query's filters and search (all must hold). The query should be normalised (querySchema). */
export function compileMatcher(q: Pick<Query, 'signal' | 'filters' | 'search'>): Matcher {
  const parts = q.filters.map((f) => filterMatcher(q.signal, f))
  if (q.search) {
    const col = SEARCH_COLUMN[q.signal]
    const needle = q.search.toLowerCase()
    parts.push((row) => typeof row[col] === 'string' && (row[col] as string).toLowerCase().includes(needle))
  }
  return (row) => parts.every((p) => p(row))
}
