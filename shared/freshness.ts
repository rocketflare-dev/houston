// How far search trails ingest, and the stretch of a chart that may still be filling in.

/**
 * Rows become searchable ~70 s p50 / ~95 s p95 after ingest (a 60 s roll; docs/basin-spike.md). Two minutes covers
 * p95 with a margin. Monitors wait a minute longer (`EVAL_LAG_MS`): a check must not miss rows, a chart only shades.
 */
export const SEARCH_LAG_MS = 2 * 60_000

/** "about 2 min", for copy that states the lag. */
export const SEARCH_LAG_TEXT = `about ${SEARCH_LAG_MS / 60_000} min`

/**
 * The part of [from, to) that may still be arriving at `now`: [now − lag, now] clipped to the window, or null when
 * the window ends before it (an absolute range in the past) or starts after now.
 */
export function lagBand(from: number, to: number, now: number, lag = SEARCH_LAG_MS): { from: number; to: number } | null {
  const start = Math.max(from, now - lag)
  const end = Math.min(to, now)
  return end > start ? { from: start, to: end } : null
}

/** Whether a bucket [start, start + ms) overlaps the band. */
export const inBand = (start: number, ms: number, band: { from: number; to: number } | null) => !!band && start + ms > band.from && start < band.to
