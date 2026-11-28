// Strict row checks against a stream schema, before send(). Basin accepts bad rows and then drops or coerces them
// without an error (docs/basin-spike.md), so anything it would not store exactly as sent is refused here.
import type { Field, StreamSchema } from './schema.ts'

export type Row = Record<string, unknown>

/** RFC3339 in UTC with `Z`, at most milliseconds (Basin truncates anything finer). */
const TS_RE = /^(\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const INT32 = 2 ** 31

const isJson = (v: unknown) => Array.isArray(v) || (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype)

function checkValue(f: Field, v: unknown): string | null {
  switch (f.type) {
    case 'string':
      return typeof v === 'string' ? null : 'not a string'
    case 'bool':
      return typeof v === 'boolean' ? null : 'not a boolean'
    case 'int32':
      return Number.isInteger(v) && (v as number) >= -INT32 && (v as number) < INT32 ? null : 'not an int32'
    case 'int64':
      return Number.isSafeInteger(v) ? null : 'not an int64'
    case 'float32':
    case 'float64':
      // NaN and Infinity would be serialised as null
      return typeof v === 'number' && Number.isFinite(v) ? null : 'not a finite number'
    case 'timestamp': {
      const m = typeof v === 'string' ? TS_RE.exec(v) : null
      return m && Number(m[1]) >= 1970 && Number.isFinite(Date.parse(v as string)) ? null : 'not an RFC3339 UTC timestamp'
    }
    case 'json':
      // an object or array; a string would be stored double-encoded
      return isJson(v) ? null : 'not an object or array'
  }
}

/** Compiled once per schema: returns null for a good row, or the first problem. */
export function validator(schema: StreamSchema) {
  const byName = new Map(schema.fields.map((f) => [f.name, f]))
  const required = schema.fields.filter((f) => f.required)
  return (row: Row): string | null => {
    for (const f of required) if (row[f.name] === undefined) return `${f.name}: missing`
    for (const k in row) {
      const f = byName.get(k)
      if (!f) return `${k}: unknown field`
      const v = row[k]
      if (v === undefined) continue
      const err = checkValue(f, v)
      if (err) return `${k}: ${err}`
    }
    return null
  }
}

/** Splits rows into the valid ones and a count of the rest, with the first few reasons. */
export function partition(schema: StreamSchema, rows: Row[]): { valid: Row[]; rejected: number; reasons: string[] } {
  const check = validator(schema)
  const valid: Row[] = []
  const reasons: string[] = []
  let rejected = 0
  for (const r of rows) {
    const err = check(r)
    if (!err) valid.push(r)
    else if (++rejected <= 3) reasons.push(err)
  }
  return { valid, rejected, reasons }
}
