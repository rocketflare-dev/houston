// Splits rows into send() batches whose JSON array stays within the Basin request limit.
import type { Row } from './validate.ts'

/** Basin Pipelines takes at most 5 MB per send(); counted as the UTF-8 bytes of the JSON array. */
export const MAX_BATCH_BYTES = 5_000_000
/** A single row bigger than this is refused (it would crowd a batch on its own). */
export const MAX_ROW_BYTES = 1_000_000

const enc = new TextEncoder()
export const jsonBytes = (v: unknown) => enc.encode(JSON.stringify(v)).length

/** Batches in input order, plus rows too big to send. `bytes` is the JSON sent, over all batches. */
export function batches(rows: Row[], maxBatch = MAX_BATCH_BYTES, maxRow = Math.min(MAX_ROW_BYTES, maxBatch - 2)) {
  const out: Row[][] = []
  let tooBig = 0
  let bytes = 0
  let cur: Row[] = []
  let size = 2 // []
  for (const r of rows) {
    const n = jsonBytes(r)
    if (n > maxRow) {
      tooBig++
      continue
    }
    const add = cur.length ? n + 1 : n // comma
    if (size + add > maxBatch) {
      out.push(cur)
      bytes += size
      cur = []
      size = 2
    }
    size += cur.length ? n + 1 : n
    cur.push(r)
  }
  if (cur.length) {
    out.push(cur)
    bytes += size
  }
  return { batches: out, tooBig, bytes }
}
