// The prompt's hints: top values of a few key fields and the attribute keys seen recently, from the D1 facet cache
// (5 min) or fresh from Basin, in parallel, within a time budget. Whatever isn't ready in time is left out.
import { JSON_COLUMNS, KEY_RE, parseField } from '../../../shared/query/ast'
import { basinQuery, recordQuery, type BasinConfig, type QueryKind } from '../basin'
import { compileFacet, compileQuery, type Ctx } from '../query/compile'
import { cachedFacet, storeFacet, type FacetValue } from '../facets'
import { FACET_FIELDS, type AskSignal, type FacetHint, type KeysHint } from './prompt'

/** Facet window for hints: wide enough for "yesterday", cached like the Explorer's facets. */
export const HINT_WINDOW = '24h'
/** Attribute keys come from a sample of the newest rows. */
const KEYS_WINDOW = '1h'
const KEYS_SAMPLE = 100
/** The facet_cache "field" for the key sample (not a valid field name, so it can't collide). */
export const KEYS_FIELD = '@keys'
export const CONTEXT_BUDGET_MS = 5000

export type ContextDeps = {
  db: D1Database
  basin: BasinConfig | null
  ctx: Ctx
  waitUntil(p: Promise<unknown>): void
  budgetMs?: number
}

export async function askContext(d: ContextDeps, signals: readonly AskSignal[]): Promise<{ facets: FacetHint[]; keys: KeysHint[] }> {
  const facets: FacetHint[] = []
  const keys: KeysHint[] = []
  const tasks: Promise<void>[] = []
  for (const signal of signals) {
    for (const field of FACET_FIELDS[signal]) if (parseField(signal, field)) tasks.push(facet(d, signal, field).then((values) => void (values.length && facets.push({ signal, field, values }))))
    tasks.push(keySample(d, signal).then((ks) => void (ks.length && keys.push({ signal, keys: ks }))))
  }
  const all = Promise.allSettled(tasks)
  d.waitUntil(all) // fresh lookups finish (and fill the cache) even if the budget runs out
  let timer: ReturnType<typeof setTimeout> | null = null
  await Promise.race([all, new Promise((r) => (timer = setTimeout(r, d.budgetMs ?? CONTEXT_BUDGET_MS)))])
  clearTimeout(timer)
  // stable order, whatever finished first
  const order = (s: AskSignal, f: string) => signals.indexOf(s) * 100 + FACET_FIELDS[s].indexOf(f)
  return { facets: [...facets].sort((a, b) => order(a.signal, a.field) - order(b.signal, b.field)), keys: [...keys].sort((a, b) => signals.indexOf(a.signal) - signals.indexOf(b.signal)) }
}

async function cached(d: ContextDeps, signal: string, field: string, window: string, fresh: () => Promise<FacetValue[]>): Promise<FacetValue[]> {
  const hit = await cachedFacet(d.db, d.ctx.projectId, signal, field, window, d.ctx.now).catch(() => null)
  if (hit) return hit.values
  if (!d.basin) return []
  try {
    const values = await fresh()
    d.waitUntil(storeFacet(d.db, d.ctx.projectId, signal, field, window, values, d.ctx.now).catch((e) => console.error('facet_cache', e)))
    return values
  } catch (e) {
    console.error('ask context', signal, field, (e as Error)?.message)
    return []
  }
}

async function query(d: ContextDeps, kind: QueryKind, sql: string, json: string[] = []) {
  const r = await basinQuery(d.basin, sql, { json })
  d.waitUntil(recordQuery(d.db, { projectId: d.ctx.projectId, kind, ms: r.ms, bytesScanned: r.bytesScanned, filesScanned: r.filesScanned, rows: r.rows.length, error: null }).catch(() => {}))
  return r.rows
}

const facet = (d: ContextDeps, signal: AskSignal, field: string) =>
  cached(d, signal, field, HINT_WINDOW, async () => {
    const { sql } = compileFacet({ signal, timeRange: { last: HINT_WINDOW }, filters: [] }, field, d.ctx)
    return (await query(d, 'facet', sql)).map((x) => ({ value: x.value, count: Number(x.count) }))
  })

/** attr./res. keys in the newest rows, by how many rows have them. Promoted keys are columns already. */
export function keysOf(signal: AskSignal, rows: readonly Record<string, unknown>[]): FacetValue[] {
  const n = new Map<string, number>()
  for (const r of rows)
    for (const [col, prefix] of [['attributes', 'attr.'], ['resource', 'res.']] as const) {
      const o = r[col]
      if (o && typeof o === 'object' && !Array.isArray(o)) for (const k of Object.keys(o)) if (KEY_RE.test(k) && parseField(signal, prefix + k)?.kind === 'json') n.set(prefix + k, (n.get(prefix + k) ?? 0) + 1)
    }
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([value, count]) => ({ value, count }))
}

const keySample = async (d: ContextDeps, signal: AskSignal) =>
  (
    await cached(d, signal, KEYS_FIELD, KEYS_WINDOW, async () => {
      const { sql } = compileQuery({ signal, timeRange: { last: KEYS_WINDOW }, filters: [], limit: KEYS_SAMPLE }, d.ctx)
      return keysOf(signal, await query(d, 'ask_keys', sql, JSON_COLUMNS[signal]))
    })
  ).map((v) => String(v.value))
