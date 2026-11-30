// The prompt's hints: top values of a few key fields and the attribute keys seen recently, from the D1 facet cache
// (5 min) or fresh from Basin, in parallel, within a time budget. Whatever isn't ready in time is left out.
import { JSON_COLUMNS, KEY_RE, parseField } from '../../../shared/query/ast'
import { BasinError } from '../basin'
import { compileQuery } from '../query/compile'
import { cachedValues, topValues, type FacetDeps, type FacetValue } from '../facets'
import { FACET_FIELDS, type AskSignal, type FacetHint, type KeysHint } from './prompt'

/** Facet window for hints: wide enough for "yesterday", cached like the Explorer's facets. */
export const HINT_WINDOW = '24h'
/** Attribute keys come from a sample of the newest rows. */
const KEYS_WINDOW = '1h'
const KEYS_SAMPLE = 100
/** The facet_cache "field" for the key sample (not a valid field name, so it can't collide). */
export const KEYS_FIELD = '@keys'
export const CONTEXT_BUDGET_MS = 5000

export type ContextDeps = FacetDeps & { budgetMs?: number }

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

/** A lookup's values, or [] when it fails (hints are optional; not_configured is expected in dev and not logged). */
async function orNone(what: string, lookup: Promise<{ values: FacetValue[] }>): Promise<FacetValue[]> {
  try {
    return (await lookup).values
  } catch (e) {
    if (!(e instanceof BasinError && e.kind === 'not_configured')) console.error('ask context', what, (e as Error)?.message)
    return []
  }
}

const facet = (d: ContextDeps, signal: AskSignal, field: string) => orNone(`${signal} ${field}`, topValues(d, signal, field, HINT_WINDOW))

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
    await orNone(
      `${signal} keys`,
      cachedValues(d, signal, KEYS_FIELD, KEYS_WINDOW, async () => {
        const { sql } = compileQuery({ signal, timeRange: { last: KEYS_WINDOW }, filters: [], limit: KEYS_SAMPLE }, d.ctx)
        return keysOf(signal, (await d.basin(sql, { kind: 'ask_keys', projectId: d.ctx.projectId, json: JSON_COLUMNS[signal] })).rows)
      }),
    )
  ).map((v) => String(v.value))
