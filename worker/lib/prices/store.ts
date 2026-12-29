// Model prices: Cloudflare's own page for Workers AI and a public price file for every other provider, fetched by the cron
// once a day and after each deploy, and kept, cut down, in D1's app_state; and the lookup over them. There is no table in the
// code to fall back on: a model they lack has no price. A failed or suspicious fetch changes nothing.
import { normaliseModel } from '../../../otel/src/pricing'
import type { LlmPrice, LlmPrices } from '../../../shared/llm-usage'
import type { ModelPricesResponse, PriceSource } from '../../../shared/model-prices'
import { parsePrices, parseWorkersAi, PriceFileError, type PriceRow, type PriceTable } from './parse'
import { familyOf, ownerOf, type Family } from './providers'

/** app_state: the price file's prices (Stored, JSON) and when it was last asked with success (ms), the same of Cloudflare's page, when to ask next (ms), and the newest deploy that has asked (ms). */
export const PRICES_KEY = 'genai_prices'
export const CHECKED_KEY = 'genai_prices_checked_at'
export const CF_PRICES_KEY = 'genai_prices_cloudflare'
export const CF_CHECKED_KEY = 'genai_prices_cloudflare_checked_at'
export const DUE_KEY = 'genai_prices_due_at'
export const DEPLOY_KEY = 'genai_prices_deploy'

export const REFRESH_MS = 24 * 3600_000
export const RETRY_MS = 3600_000
/** What Cloudflare charges for Workers AI, as markdown: the price file is behind on these. Off with GENAI_PRICES_URL. */
export const WORKERS_AI_URL = 'https://developers.cloudflare.com/workers-ai/platform/pricing/index.md'
/** The price file is about 7 MB. */
export const MAX_FILE_BYTES = 16 * 1024 * 1024
export const FETCH_TIMEOUT_MS = 30_000

/** `deploy`: the deploy whose parser cut `table` down. */
type Stored = { url: string; etag: string | null; fetchedAt: number; count: number; table: PriceTable; deploy?: number }

/** When the running version was uploaded (ms); 0 without the binding. A time, not the id: in a gradual deploy the old and new versions take turns, and only the newer one counts. */
const deployOf = (env: Partial<Pick<Env, 'CF_VERSION_METADATA'>>) => Date.parse(env.CF_VERSION_METADATA?.timestamp ?? '') || 0

/** The price file, or null when it is off (empty) or not https. */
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

type Source = { name: string; url: string; key: string; checkedKey: string; parse(text: string): { count: number; table: PriceTable } }
const LITELLM = /^https:\/\/raw\.githubusercontent\.com\/BerriAI\/litellm\//i
const sourcesOf = (file: URL): Source[] => [
  { name: LITELLM.test(file.href) ? 'LiteLLM' : file.host, url: file.href, key: PRICES_KEY, checkedKey: CHECKED_KEY, parse: parsePrices },
  { name: 'Cloudflare', url: WORKERS_AI_URL, key: CF_PRICES_KEY, checkedKey: CF_CHECKED_KEY, parse: parseWorkersAi },
]

/** Fetches and stores one source's prices. Throws when that fails; the old ones stay. */
async function refresh(db: D1Database, src: Source, now: number, deploy: number, f: typeof fetch): Promise<'unchanged' | 'stored'> {
  const last = parseStored(await read(db, src.key))
  const same = last?.url === src.url ? last : null
  // what is stored was cut down by an older parser: the whole file again, changed or not
  const etag = same && (same.deploy ?? 0) >= deploy ? same.etag : null
  const checked = write(db, src.checkedKey, String(now))
  // nothing in the request says whose install it is
  const res = await f(src.url, {
    headers: { accept: 'application/json, text/markdown, text/plain', 'user-agent': 'price-refresh', ...(etag ? { 'if-none-match': etag } : {}) },
    redirect: 'manual', // it could leave https
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (res.status === 304 && etag) {
    await checked.run()
    return 'unchanged'
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {})
    throw new PriceFileError(`HTTP ${res.status}`)
  }
  const { count, table } = src.parse(await bodyText(res))
  if (same && count < same.count / 2) throw new PriceFileError(`${count} entries, had ${same.count}`)
  const tag = res.headers.get('etag')
  const next: Stored = { url: src.url, etag: tag && tag.length <= 200 ? tag : null, fetchedAt: now, count, table, deploy }
  await db.batch([write(db, src.key, JSON.stringify(next)), checked])
  memo = null
  console.log(`genai prices: ${count} models from ${new URL(src.url).host}`)
  return 'stored'
}

/**
 * Refreshes both sources when due (the cron asks every minute); one failing leaves the other's result in place. Throws when
 * either did, and both are asked again in RETRY_MS.
 */
export async function refreshPrices(env: Env, now = Date.now(), f: typeof fetch = fetch): Promise<'off' | 'not_due' | 'unchanged' | 'stored'> {
  const url = priceUrl(env)
  if (!url) return 'off'
  const deploy = deployOf(env)
  if (!(await claim(env.DB, now, deploy))) return 'not_due'
  const sources = sourcesOf(url)
  const results = await Promise.allSettled(sources.map((src) => refresh(env.DB, src, now, deploy, f)))
  const failed = results.flatMap((x, i) => (x.status === 'rejected' ? [`${new URL(sources[i].url).host}: ${x.reason instanceof Error ? x.reason.message : x.reason}`] : []))
  if (failed.length) throw new PriceFileError(failed.join('; '))
  await write(env.DB, DUE_KEY, String(now + REFRESH_MS)).run()
  return results.some((x) => x.status === 'fulfilled' && x.value === 'stored') ? 'stored' : 'unchanged'
}

/** The cron's call: a failure is logged, never thrown. */
export const runPrices = (env: Env): Promise<unknown> => refreshPrices(env).catch((e) => console.error('genai prices: kept the last ones:', e instanceof Error ? e.message : e))

// --- lookup ---

/** What a call to `model` at `provider` costs, or null: unknown, or only known at somebody else's. */
export type PriceOf = (provider: string | null, model: string | null) => LlmPrice | null
export type Prices = { priceOf: PriceOf; info: LlmPrices }

const priceOfRow = ([, input, output, r, w]: PriceRow): LlmPrice => ({ input, output, ...(r !== null && { cacheRead: r }), ...(w !== null && { cacheWrite: w }) })

type Loaded = { table: PriceTable; sources: PriceSource[] }
/** What is stored of each source, as one table: Workers AI is Cloudflare's own page alone once there is one. */
async function load(env: Env): Promise<Loaded & { on: boolean }> {
  const url = priceUrl(env)
  if (!url) return { on: false, table: {}, sources: [] }
  const all = await Promise.all(
    sourcesOf(url).map(async (src) => {
      const [value, checked] = await Promise.all([read(env.DB, src.key), read(env.DB, src.checkedKey)])
      const stored = parseStored(value)
      return { table: stored?.table, source: { name: src.name, host: new URL(src.url).host, checkedAt: stored && (Number(checked) || stored.fetchedAt) } }
    }),
  )
  return { on: true, table: Object.assign({}, ...all.map((x) => x.table)) as PriceTable, sources: all.map((x) => x.source) }
}

/** The price of `model` at one family: its exact id, else `normaliseModel`'s. */
function familyLookup(table: PriceTable): (family: Family, model: string) => LlmPrice | null {
  const fetched = new Map<Family, Map<string, LlmPrice>>()
  for (const [f, rows] of Object.entries(table)) fetched.set(f as Family, new Map(rows.map((r) => [r[0], priceOfRow(r)])))
  return (family, model) => {
    const at = fetched.get(family)
    return at?.get(model.trim().toLowerCase()) ?? at?.get(normaliseModel(model)) ?? null
  }
}

function lookup(table: PriceTable): PriceOf {
  const priceAt = familyLookup(table)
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

/** The prices to use now. Off, never fetched or unreadable: none. */
export async function loadPrices(env: Env, now = Date.now()): Promise<Prices> {
  const url = priceUrl(env)?.href ?? null
  if (memo && memo.url === url && now - memo.at < MEMO_MS && now >= memo.at) return memo.prices
  const { table, sources } = await load(env)
  const prices: Prices = { priceOf: lookup(table), info: { sources } }
  memo = { at: now, url, prices }
  return prices
}

/** Every price in use, and when they were last synced. From D1 each time: it is asked for after a sync. */
export async function listPrices(env: Env): Promise<ModelPricesResponse> {
  const [{ on, table, sources }, due] = await Promise.all([load(env), read(env.DB, DUE_KEY)])
  return {
    prices: Object.entries(table).flatMap(([provider, rows]) => rows.map((r) => ({ provider, model: r[0], ...priceOfRow(r) }))),
    sync: { sources, nextAt: on ? Number(due) || null : null },
  }
}
