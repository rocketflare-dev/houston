// The public price file (JSON: model key → fields, USD per token) cut down to the providers and the numbers houston
// uses. It is somebody else's data: nothing in it is trusted, an entry that isn't plainly a price is left out.
import { FAMILIES, sourceFamily, sourcePrefix, type Family } from './providers'

/** `[model id, input, output, cache read, cache write]`, USD per 1M tokens; null for a price the file doesn't have. */
export type PriceRow = [id: string, input: number, output: number, cacheRead: number | null, cacheWrite: number | null]
export type PriceTable = Partial<Record<Family, PriceRow[]>>

export class PriceFileError extends Error {}

/** Models whose reply isn't billed as tokens: no output price is no gap. */
const INPUT_ONLY = new Set(['embedding', 'decisions', 'extraction'])
const MODES = new Set(['chat', 'completion', 'responses', ...INPUT_ONLY])
/** USD per 1M tokens; dearer than any model is sold for, so a mistake. */
export const MAX_USD = 2_000
/** Entries kept; the file has about 1,200 that qualify. */
export const MAX_ENTRIES = 5_000
const ID_RE = /^[\w@.:+/-]{1,120}$/

const own = (o: object, key: string): unknown => (Object.hasOwn(o, key) ? (o as Record<string, unknown>)[key] : undefined)
/** Per token → per 1M, without the float noise; null when it isn't a price. */
function perMillion(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null
  const usd = Number((v * 1e6).toPrecision(9))
  return usd <= MAX_USD ? usd : null
}

function row(key: string, entry: unknown): [Family, PriceRow] | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const provider = own(entry, 'litellm_provider')
  const mode = own(entry, 'mode')
  const family = typeof provider === 'string' ? sourceFamily(provider) : undefined
  if (!family || typeof mode !== 'string' || !MODES.has(mode)) return null
  const prefix = sourcePrefix(family)
  const id = (key.startsWith(prefix) ? key.slice(prefix.length) : key).toLowerCase()
  // `bedrock/<region>/…`, `azure/<region>/…`: a span doesn't say where it ran
  if (!ID_RE.test(id) || ((family === 'bedrock' || family === 'azure') && id.includes('/'))) return null
  const input = perMillion(own(entry, 'input_cost_per_token'))
  const output = perMillion(own(entry, 'output_cost_per_token')) ?? (INPUT_ONLY.has(mode) ? 0 : null)
  // 0 stands for "billed some other way" and "not known yet" as often as for free: no price, rather than a free call
  if (!input || output === null || (output === 0 && !INPUT_ONLY.has(mode))) return null
  // a free cache write is a price some have, a free read is a gap
  return [family, [id, input, output, perMillion(own(entry, 'cache_read_input_token_cost')) || null, perMillion(own(entry, 'cache_creation_input_token_cost'))]]
}

/** Throws PriceFileError when it isn't such a file, or nothing in it is of use. */
export function parsePrices(text: string): { count: number; table: PriceTable } {
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch {
    throw new PriceFileError('not JSON')
  }
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new PriceFileError('not an object')
  const found = new Map<Family, Map<string, PriceRow>>(FAMILIES.map((f) => [f, new Map()]))
  let count = 0
  for (const key of Object.keys(file)) {
    const r = row(key, own(file, key))
    if (!r || found.get(r[0])!.has(r[1][0])) continue
    if (++count > MAX_ENTRIES) throw new PriceFileError(`more than ${MAX_ENTRIES} entries`)
    found.get(r[0])!.set(r[1][0], r[1])
  }
  if (!count) throw new PriceFileError('no usable entries')
  const table: PriceTable = {}
  for (const [f, rows] of found) if (rows.size) table[f] = [...rows.values()]
  return { count, table }
}
