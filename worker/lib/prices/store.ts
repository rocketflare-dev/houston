// Model prices: a public price file fetched by the cron, once a day and after each deploy, and kept, cut down, in D1's app_state; and the
// lookup over it, then over the table in the code (otel/src/pricing.ts). A failed or suspicious fetch changes nothing.
import { DEFAULT_GEN_AI_PRICING, GEN_AI_PRICING_DATE, normaliseModel } from '../../../otel/src/pricing'
import type { LlmPrice, LlmPrices } from '../../../shared/llm-usage'
import type { ModelPrice, ModelPricesResponse } from '../../../shared/model-prices'
import { parsePrices, PriceFileError, type PriceTable } from './parse'
import { familyOf, ownerOf, type Family } from './providers'

/** app_state: the prices (Stored, JSON), when the source was last asked with success (ms), when to ask next (ms), and the newest deploy that has asked (ms). */
export const PRICES_KEY = 'genai_prices'
export const CHECKED_KEY = 'genai_prices_checked_at'
export const DUE_KEY = 'genai_prices_due_at'
export const DEPLOY_KEY = 'genai_prices_deploy'

export const REFRESH_MS = 24 * 3600_000
export const RETRY_MS = 3600_000
/** The file is about 7 MB. */
export const MAX_FILE_BYTES = 16 * 1024 * 1024
export const FETCH_TIMEOUT_MS = 30_000

/** `deploy`: the deploy whose parsePrices cut `table` down. */
type Stored = { url: string; etag: string | null; fetchedAt: number; count: number; table: PriceTable; deploy?: number }

/** When the running version was uploaded (ms); 0 without the binding. A time, not the id: in a gradual deploy the old and new versions take turns, and only the newer one counts. */
const deployOf = (env: Partial<Pick<Env, 'CF_VERSION_METADATA'>>) => Date.parse(env.CF_VERSION_METADATA?.timestamp ?? '') || 0

/** The source, or null when it is off (empty) or not https. */
export function priceUrl(env: Pick<Env, 'GENAI_PRICES_URL'>): URL | null {
  if (!env.GENAI_PRICES_URL) return null
  const url = URL.parse(env.GENAI_PRICES_URL)
  if (url?.protocol === 'https:') return url
  console.error('genai prices: GENAI_PRICES_URL is not an https URL')
  return null
}

const read = async (db: D1Database, key: string) => (await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(key).first<{ value: string }>())?.value
const write = (db: D1Database, key: string, value: string) => db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, value)

function parseStored(value: string | undefined): Stored | null {
  try {
    return value ? (JSON.parse(value) as Stored) : null
  } catch {
    return null
  }
}

/** True for one caller when a refresh is due, or this deploy is the first to ask. It moves the due time on by RETRY_MS first, so a run that dies is retried. */
async function claim(db: D1Database, now: number, deploy: number): Promise<boolean> {
  // one transaction: the second statement is what makes the first false for the next caller
  const [r] = await db.batch([
    db
      .prepare(
        `INSERT INTO app_state (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value
         WHERE CAST(app_state.value AS INTEGER) <= ?3 OR ?4 > COALESCE((SELECT CAST(d.value AS INTEGER) FROM app_state d WHERE d.key = ?5), 0)`,
      )
      .bind(DUE_KEY, String(now + RETRY_MS), now, deploy, DEPLOY_KEY),
    db
      .prepare('INSERT INTO app_state (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE CAST(app_state.value AS INTEGER) < ?3')
      .bind(DEPLOY_KEY, String(deploy), deploy),
  ])
  return (r.meta.changes ?? 0) > 0
}

/** The body as text, given up on past MAX_FILE_BYTES whatever its headers say. */
async function bodyText(res: Response): Promise<string> {
  if (!res.body) throw new PriceFileError('empty')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    bytes += value.byteLength
    if (bytes > MAX_FILE_BYTES) {
      await reader.cancel().catch(() => {})
      throw new PriceFileError(`over ${MAX_FILE_BYTES} bytes`)
    }
    text += decoder.decode(value, { stream: true })
  }
}

/** Fetches and stores the prices when due (the cron asks every minute). Throws when that fails; the old ones stay. */
export async function refreshPrices(env: Env, now = Date.now(), f: typeof fetch = fetch): Promise<'off' | 'not_due' | 'unchanged' | 'stored'> {
  const url = priceUrl(env)
  if (!url) return 'off'
  const deploy = deployOf(env)
  if (!(await claim(env.DB, now, deploy))) return 'not_due'
  const last = parseStored(await read(env.DB, PRICES_KEY))
  const same = last?.url === url.href ? last : null
  // what is stored was cut down by an older parsePrices: the whole file again, changed or not
  const etag = same && (same.deploy ?? 0) >= deploy ? same.etag : null
  const done = [write(env.DB, CHECKED_KEY, String(now)), write(env.DB, DUE_KEY, String(now + REFRESH_MS))]
  // nothing in the request says whose install it is
  const res = await f(url.href, {
    headers: { accept: 'application/json, text/plain', 'user-agent': 'price-refresh', ...(etag ? { 'if-none-match': etag } : {}) },
    redirect: 'manual', // it could leave https
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (res.status === 304 && etag) {
    await env.DB.batch(done)
    return 'unchanged'
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {})
    throw new PriceFileError(`HTTP ${res.status}`)
  }
  const { count, table } = parsePrices(await bodyText(res))
  if (same && count < same.count / 2) throw new PriceFileError(`${count} entries, had ${same.count}`)
  const tag = res.headers.get('etag')
  const next: Stored = { url: url.href, etag: tag && tag.length <= 200 ? tag : null, fetchedAt: now, count, table, deploy }
  await env.DB.batch([write(env.DB, PRICES_KEY, JSON.stringify(next)), ...done])
  memo = null
  console.log(`genai prices: ${count} models`)
  return 'stored'
}

/** The cron's call: a failure is logged, never thrown. */
export const runPrices = (env: Env): Promise<unknown> => refreshPrices(env).catch((e) => console.error('genai prices: kept the last ones:', e instanceof Error ? e.message : e))

// --- lookup ---

/** What a call to `model` at `provider` costs, or null: unknown, or only known at somebody else's. */
export type PriceOf = (provider: string | null, model: string | null) => LlmPrice | null
export type Prices = { priceOf: PriceOf; info: LlmPrices }

const BUILT_IN = new Map(Object.entries(DEFAULT_GEN_AI_PRICING).map(([id, p]) => [id, { ...p, from: 'built-in' } as LlmPrice]))

/** The price of `model` at one family: fetched, else built in. */
function familyLookup(stored: Stored | null): (family: Family, model: string) => LlmPrice | null {
  const fetched = new Map<Family, Map<string, LlmPrice>>()
  for (const [f, rows] of Object.entries(stored?.table ?? {}))
    fetched.set(f as Family, new Map(rows.map(([id, input, output, r, w]) => [id, { input, output, ...(r !== null && { cacheRead: r }), ...(w !== null && { cacheWrite: w }), from: 'fetched' }])))
  return (family, model) => {
    const id = model.trim().toLowerCase()
    const bare = normaliseModel(model)
    const at = fetched.get(family)
    // the table in the code has the makers' own prices only
    return at?.get(id) ?? at?.get(bare) ?? (family === ownerOf(bare) ? (BUILT_IN.get(id) ?? BUILT_IN.get(bare)) : undefined) ?? null
  }
}

function lookup(stored: Stored | null): PriceOf {
  const priceAt = familyLookup(stored)
  return (provider, model) => {
    if (!model) return null
    const family = provider ? familyOf(provider) : ownerOf(model)
    return family ? priceAt(family, model) : null
  }
}

/** Parsed prices are kept this long per isolate. */
export const MEMO_MS = 5 * 60_000
let memo: { at: number; url: string | null; prices: Prices } | null = null
export const resetPrices = () => void (memo = null)

/** The prices to use now. Off, never fetched or unreadable: the table in the code alone. */
export async function loadPrices(env: Env, now = Date.now()): Promise<Prices> {
  const url = priceUrl(env)?.href ?? null
  if (memo && memo.url === url && now - memo.at < MEMO_MS && now >= memo.at) return memo.prices
  const [value, checked] = url ? await Promise.all([read(env.DB, PRICES_KEY), read(env.DB, CHECKED_KEY)]) : []
  const stored = parseStored(value)
  const prices: Prices = {
    priceOf: lookup(stored),
    info: { fetched: stored && { host: new URL(stored.url).host, at: stored.fetchedAt, checkedAt: Number(checked) || stored.fetchedAt, models: stored.count }, builtIn: GEN_AI_PRICING_DATE },
  }
  memo = { at: now, url, prices }
  return prices
}


/** Every price a call can get, and when they were last synced. From D1 each time: it is asked for after a sync. */
export async function listPrices(env: Env): Promise<ModelPricesResponse> {
  const url = priceUrl(env)
  const [value, checked, due] = url ? await Promise.all([PRICES_KEY, CHECKED_KEY, DUE_KEY].map((k) => read(env.DB, k))) : []
  const stored = parseStored(value)
  const priceAt = familyLookup(stored)
  const prices: ModelPrice[] = []
  const add = (family: Family, model: string, from?: LlmPrice['from']) => {
    const price = priceAt(family, model)
    if (price && (!from || price.from === from)) prices.push({ provider: family, model, ...price })
  }
  for (const [family, rows] of Object.entries(stored?.table ?? {})) for (const [model] of rows) add(family as Family, model)
  // the built-in ones the fetched list has no answer for
  for (const model of BUILT_IN.keys()) {
    const family = ownerOf(model)
    if (family) add(family, model, 'built-in')
  }
  return {
    prices,
    sync: { host: url && new URL(stored?.url ?? url).host, checkedAt: stored && (Number(checked) || stored.fetchedAt), nextAt: stored && (Number(due) || null), builtIn: GEN_AI_PRICING_DATE },
  }
}
