// drizzle on Basin SQL: drizzle-cube builds Postgres-dialect SQL through drizzle's pg-proxy driver, and this turns it
// into Basin SQL. Basin takes no bound parameters, so `$n` become escaped literals; it has no OFFSET, so that is
// emulated; and typed selects get positional rows in the response schema's column order.
import { drizzle } from 'drizzle-orm/pg-proxy'
import type { BasinResult } from '../basin'
import { HARD_LIMIT } from '../query/compile'

/** One parameter as a SQL literal. Strings get `''` doubling (nothing else is special in a standard SQL string). */
export function formatValue(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL'
  if (typeof v === 'bigint') return v.toString()
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  if (v instanceof Date) {
    if (!Number.isFinite(v.getTime())) throw new Error('invalid date parameter')
    return `TIMESTAMP '${v.toISOString()}'`
  }
  if (Array.isArray(v)) return `make_array(${v.map(formatValue).join(', ')})`
  if (typeof v === 'object') return quote(JSON.stringify(v))
  return quote(String(v))
}

function quote(s: string): string {
  if (s.includes('\u0000')) throw new Error('NUL in a string parameter')
  return "'" + s.replace(/'/g, "''") + "'"
}

/** `$1`, `$2`… → literals, outside quoted strings and identifiers only; `$1` never matches the start of `$10`. */
export function inlineParams(query: string, params: unknown[]): string {
  if (!params.length) return query
  let out = ''
  let q: "'" | '"' | null = null
  for (let i = 0; i < query.length; i++) {
    const ch = query[i]
    if (q) {
      out += ch
      if (ch === q) {
        // a doubled quote is an escaped quote, not the end
        if (query[i + 1] === q) out += query[++i]
        else q = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      q = ch
      out += ch
      continue
    }
    if (ch === '$') {
      const m = /^\$(\d+)/.exec(query.slice(i, i + 12))
      if (m) {
        const n = Number(m[1]) - 1
        if (n < 0 || n >= params.length) throw new Error(`no value for SQL parameter $${n + 1}`)
        out += formatValue(params[n])
        i += m[0].length - 1
        continue
      }
    }
    out += ch
  }
  return out
}

export type BasinSql = { sql: string; skipRows: number }

/**
 * Basin has no OFFSET: a trailing `LIMIT n OFFSET m` becomes `LIMIT n+m` and the first m rows are dropped after the
 * query returns (likewise a bare trailing OFFSET). A trailing LIMIT is capped at HARD_LIMIT.
 */
export function rewriteForBasin(query: string): BasinSql {
  const lo = /\slimit\s+(\d+)\s+offset\s+(\d+)\s*$/i.exec(query)
  if (lo) {
    const offset = Number(lo[2])
    return { sql: `${query.slice(0, lo.index)} limit ${Math.min(Number(lo[1]) + offset, HARD_LIMIT)}`, skipRows: offset }
  }
  const o = /\soffset\s+(\d+)\s*$/i.exec(query)
  if (o) return { sql: query.slice(0, o.index), skipRows: Number(o[1]) }
  const l = /\slimit\s+(\d+)\s*$/i.exec(query)
  if (l && Number(l[1]) > HARD_LIMIT) return { sql: `${query.slice(0, l.index)} limit ${HARD_LIMIT}`, skipRows: 0 }
  return { sql: query, skipRows: 0 }
}

/** Object rows → positional arrays in column order: what pg-proxy expects for a typed select (method `all`). */
export function rowsToArrays(rows: Record<string, unknown>[], columns: string[]): unknown[][] {
  return rows.map((row) => columns.map((c) => row[c]))
}

/** Basin answers EXPLAIN with one `plan` row; drizzle-cube's Postgres reader wants a `QUERY PLAN` row per line. */
export function explainRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.flatMap((r) => (typeof r.plan === 'string' ? r.plan.split('\n').map((line) => ({ 'QUERY PLAN': line })) : [r]))
}

/** Runs one Basin SQL query (the caller records its cost and maps errors). */
export type BasinRun = (sql: string) => Promise<Pick<BasinResult, 'rows' | 'columns'>>

/** A drizzle database whose queries run through `run`. */
export function basinDrizzle<S extends Record<string, unknown>>(run: BasinRun, schema: S) {
  return drizzle(
    async (query, params, method) => {
      const q = rewriteForBasin(inlineParams(query, params))
      const r = await run(q.sql)
      const rows = /^\s*explain\b/i.test(q.sql) ? explainRows(r.rows) : r.rows.slice(q.skipRows)
      if (method !== 'all') return { rows }
      return { rows: rowsToArrays(rows, r.columns.length ? r.columns : Object.keys(rows[0] ?? {})) }
    },
    { schema },
  )
}
