// The last few minutes of one signal's rows, newest last, capped by age, count and bytes. Each row is kept as the
// object (for matching) and as the JSON the client gets (serialised once, without project_id).
import type { Row } from '../../../shared/query/match'

export type Entry = { at: number; row: Row; json: string }
export type RingLimits = { maxAgeMs: number; maxRows: number; maxBytes: number; maxRowBytes: number }

export const RING_LIMITS: RingLimits = {
  maxAgeMs: 5 * 60_000,
  maxRows: 5000,
  /** of JSON, per signal; the objects take about as much again */
  maxBytes: 4 * 1024 * 1024,
  /** a bigger row (a huge body) isn't tailed */
  maxRowBytes: 256 * 1024,
}

export const rowJson = (row: Row): string => {
  const { project_id: _, ...rest } = row
  return JSON.stringify(rest)
}

export class Ring {
  private list: Entry[] = []
  private head = 0
  private total = 0
  /** set by push, cleared by whoever persists the ring */
  dirty = false

  constructor(readonly limits: RingLimits = RING_LIMITS) {}

  get size() {
    return this.list.length - this.head
  }
  get bytes() {
    return this.total
  }

  /** Adds rows (arrival time `now`), evicts what no longer fits, and returns the entries added. */
  push(rows: Row[], now: number): Entry[] {
    const added: Entry[] = []
    for (const row of rows) {
      const json = rowJson(row)
      if (json.length > this.limits.maxRowBytes) continue
      const e = { at: now, row, json }
      this.list.push(e)
      this.total += json.length
      added.push(e)
    }
    if (added.length) this.dirty = true
    this.prune(now)
    return added
  }

  /** Drops entries older than maxAge, and the oldest until count and bytes fit. */
  prune(now: number) {
    const { maxAgeMs, maxRows, maxBytes } = this.limits
    while (this.size && (this.list[this.head].at < now - maxAgeMs || this.size > maxRows || this.total > maxBytes)) {
      this.total -= this.list[this.head].json.length
      this.head++
    }
    // compact now and then, so shifting stays O(1) amortised
    if (this.head > 1024 && this.head * 2 > this.list.length) {
      this.list = this.list.slice(this.head)
      this.head = 0
    }
  }

  /** Oldest first, after pruning. */
  entries(now: number): Entry[] {
    this.prune(now)
    return this.list.slice(this.head)
  }

  /** For storage: `[at, json]` pairs in chunks of at most `chunkBytes` of JSON. */
  snapshot(now: number, chunkBytes = 1024 * 1024): [number, string][][] {
    const chunks: [number, string][][] = []
    let cur: [number, string][] = []
    let bytes = 0
    for (const e of this.entries(now)) {
      if (cur.length && bytes + e.json.length > chunkBytes) {
        chunks.push(cur)
        cur = []
        bytes = 0
      }
      cur.push([e.at, e.json])
      bytes += e.json.length
    }
    if (cur.length) chunks.push(cur)
    return chunks
  }

  /** Refills from a snapshot (rows come back without project_id, which matching doesn't need). */
  restore(chunks: [number, string][][], now: number) {
    this.list = []
    this.head = 0
    this.total = 0
    for (const chunk of chunks)
      for (const [at, json] of chunk) {
        try {
          this.list.push({ at, json, row: JSON.parse(json) as Row })
          this.total += json.length
        } catch {
          // a bad chunk is skipped: the ring is a convenience, not a record
        }
      }
    this.prune(now)
  }
}
