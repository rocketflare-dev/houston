// The tail page's pure parts: reconnect backoff, the rate meter, the rows held on the page, and duplicate checks for
// the replay after a reconnect. The socket protocol is worker/lib/tail/protocol.ts.

export type TailRow = Record<string, unknown>
/** A row with a stable key for the table (rows have no id of their own). */
export type Keyed = { k: number; row: TailRow }

/** Rows the page keeps (newest first); older ones fall off the end. */
export const PAGE_ROWS = 1000
/** Rows held while paused or scrolled away; past this the oldest held are dropped (counted). */
export const HOLD_ROWS = 5000

/** Delay before reconnect attempt `n` (1-based): 1 s doubling to 30 s, with jitter (half to all of it). */
export function backoffMs(n: number, rnd: () => number = Math.random): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.max(0, n - 1))
  return Math.round(base * (0.5 + rnd() / 2))
}

/** Rows per second over a sliding window, from per-second buckets. */
export class RateMeter {
  private buckets = new Map<number, number>()
  constructor(readonly windowS = 10) {}
  add(n: number, now: number) {
    const s = Math.floor(now / 1000)
    this.buckets.set(s, (this.buckets.get(s) ?? 0) + n)
  }
  rate(now: number): number {
    const s = Math.floor(now / 1000)
    let sum = 0
    for (const [k, v] of this.buckets) {
      if (k <= s - this.windowS) this.buckets.delete(k)
      else sum += v
    }
    return sum / this.windowS
  }
  reset() {
    this.buckets.clear()
  }
}

/** Puts rows that arrived oldest first on top of the list (newest first), keeping at most `cap`. */
export function prepend(list: Keyed[], incoming: Keyed[], cap = PAGE_ROWS): Keyed[] {
  if (!incoming.length) return list
  const top = incoming.length >= cap ? incoming.slice(-cap) : incoming
  const next = top.slice().reverse()
  return next.length >= cap ? next : next.concat(list.slice(0, cap - next.length))
}

/** Appends to a hold queue (oldest first), dropping the oldest past `cap`; returns how many were dropped. */
export function hold(queue: Keyed[], incoming: Keyed[], cap = HOLD_ROWS): number {
  queue.push(...incoming)
  const over = queue.length - cap
  if (over > 0) queue.splice(0, over)
  return Math.max(0, over)
}

/** Enough of a row to tell a replayed copy from a new row. */
export function fingerprint(r: TailRow): string {
  return [r.ts, r.service, r.trace_id, r.span_id, r.severity_number, r.body ?? r.name, r.duration_ns].map((v) => (v == null ? '' : String(v))).join('\u0001')
}
