// The field picker's list: the signal's columns, then attr./res. keys seen in the rows on screen.
import { COLUMNS, KEY_RE, OPS, OPS_FOR, parseField, type Kind, type Op, type Signal } from './ast.ts'

export type FieldKind = Kind | 'json'

/** A field's kind for the value box (json for attr./res. paths), or null when it isn't a field of the signal. */
export function fieldKind(signal: Signal, field: string): FieldKind | null {
  const ref = parseField(signal, field)
  return !ref ? null : ref.kind === 'column' ? ref.type : 'json'
}

/** Ops a field takes (json fields take all of them). */
export const opsFor = (kind: FieldKind | null): readonly Op[] => (kind === null ? [] : kind === 'json' ? OPS : OPS_FOR[kind])

/** Columns first (in schema order), then every attribute and resource key in `rows`, sorted, without duplicates. */
export function fieldOptions(signal: Signal, rows: readonly Record<string, unknown>[] = []): string[] {
  const keys = new Set<string>()
  for (const r of rows.slice(0, 500))
    for (const [col, prefix] of [['attributes', 'attr.'], ['resource', 'res.']] as const) {
      const o = r[col]
      if (o && typeof o === 'object' && !Array.isArray(o)) for (const k of Object.keys(o)) if (KEY_RE.test(k)) keys.add(prefix + k)
    }
  const cols = Object.keys(COLUMNS[signal])
  // promoted keys resolve to a column, which is listed already
  const extra = [...keys].filter((k) => parseField(signal, k)?.kind === 'json').sort()
  return [...cols, ...extra]
}

/** Facet window (`/api/facets?window=`) for a range: a few fixed sizes, so the D1 cache gets hits. */
export function facetWindow(rangeMs: number): '1h' | '24h' | '7d' {
  return rangeMs <= 3600_000 ? '1h' : rangeMs <= 86400_000 ? '24h' : '7d'
}

/** Fields an aggregate can take: numeric columns and attributes for numeric fns, anything for count_distinct. */
export function aggFields(signal: Signal, rows: readonly Record<string, unknown>[], numeric: boolean): string[] {
  return fieldOptions(signal, rows).filter((f) => {
    const k = fieldKind(signal, f)
    return numeric ? k === 'number' || k === 'json' : k !== 'timestamp'
  })
}
