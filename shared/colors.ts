// Which colour token a value gets. Colour carries meaning only: severity and span status use the state colours,
// services get one of the five --series-* steps. The literals live in src/theme.css; this only picks names.

export const SERIES_COUNT = 5

/** FNV-1a: a stable small hash, so a service keeps its colour across pages and reloads. */
export function hash(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * Series step (1…SERIES_COUNT) per key. Each key prefers the slot its hash picks; while slots are free, a taken one
 * moves to the next free slot, so up to five keys never share a colour. Keys are placed in sorted order, so the same set
 * always gets the same colours.
 */
export function assignSeries(keys: Iterable<string>): Map<string, number> {
  const out = new Map<string, number>()
  const used = new Set<number>()
  for (const k of [...new Set(keys)].sort()) {
    let slot = hash(k) % SERIES_COUNT
    if (used.size < SERIES_COUNT) while (used.has(slot)) slot = (slot + 1) % SERIES_COUNT
    used.add(slot)
    out.set(k, slot + 1)
  }
  return out
}

export const seriesVar = (step: number) => `var(--series-${((step - 1) % SERIES_COUNT) + 1})`

export type Tone = 'error' | 'warning' | 'info' | 'muted'

/** Log severity (TRACE…FATAL, UNSPECIFIED) → state tone; debug and below are muted ink. */
export function severityTone(severity: unknown): Tone {
  switch (String(severity ?? '').toUpperCase()) {
    case 'FATAL':
    case 'ERROR':
      return 'error'
    case 'WARN':
      return 'warning'
    case 'INFO':
      return 'info'
    default:
      return 'muted'
  }
}

/** Span status: only ERROR has a colour. */
export const statusTone = (status: unknown): Tone => (status === 'ERROR' ? 'error' : 'muted')

/** The CSS colour of a tone. */
export const toneVar = (t: Tone) => (t === 'muted' ? 'var(--text-muted)' : `var(--color-${t})`)

/** Stack order for a severity histogram, bottom first: errors sit on the baseline where they're easiest to see. */
export const SEVERITY_ORDER = ['FATAL', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE', 'UNSPECIFIED']
