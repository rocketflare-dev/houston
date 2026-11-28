// One question → one validated AST. The model must call build_query; its arguments are tidied (nulls, ISO times,
// numeric strings), then validated by querySchema. On failure: one repair round with the zod issues, then a reason.
import { COLUMNS, querySchema, type Query } from '../../../shared/query/ast'
import { buildMessages, buildQueryTool, TOOL_NAME, type AskSignal, type PromptInput } from './prompt'
import type { ChatMessage, RunModel } from '../model'

export type AskOutcome = 'ok' | 'repaired' | 'failed' | 'refused'
export type AskResult =
  | { ok: true; query: Omit<Query, 'limit'>; explanation?: string; outcome: 'ok' | 'repaired'; ms: number }
  | { ok: false; reason: string; issues: string[]; outcome: 'failed' | 'refused'; ms: number }

export type Issue = { path: string; message: string }

/** Tool arguments → the AST input (not yet validated) and the explanation, or the model's reason for not answering. */
export function tidyArgs(raw: unknown, now: number): { input: Record<string, unknown>; explanation?: string } | { refused: string } | { error: string } {
  let a = raw
  if (typeof a === 'string') {
    try {
      a = JSON.parse(a)
    } catch {
      return { error: 'the tool arguments are not JSON' }
    }
  }
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { error: 'the tool arguments must be an object' }
  let o = a as Record<string, unknown>
  // some models nest the query one level down
  if (!('signal' in o) && o.query && typeof o.query === 'object') o = { ...(o.query as Record<string, unknown>), ...(typeof o.explanation === 'string' && { explanation: o.explanation }), ...(typeof o.unanswerable === 'string' && { unanswerable: o.unanswerable }) }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) if (v !== null && v !== '') out[k] = v
  if (typeof out.unanswerable === 'string' && out.unanswerable.trim()) return { refused: out.unanswerable.trim().slice(0, 200) }
  delete out.unanswerable
  const explanation = typeof out.explanation === 'string' ? out.explanation.slice(0, 200) : undefined
  delete out.explanation
  delete out.limit
  out.timeRange = tidyRange(out.timeRange, now)
  if (out.filters === undefined) out.filters = []
  if (Array.isArray(out.filters)) out.filters = out.filters.map((f) => tidyFilter(String(out.signal), f))
  if (Array.isArray(out.groupBy) && !out.groupBy.length) delete out.groupBy
  if (out.agg && typeof out.agg === 'object') out.agg = Object.fromEntries(Object.entries(out.agg as object).filter(([, v]) => v !== null && v !== ''))
  return { input: out, ...(explanation && { explanation }) }
}

function tidyRange(r: unknown, now: number): unknown {
  if (typeof r === 'string') return { last: r }
  if (!r || typeof r !== 'object') return r
  const o = r as Record<string, unknown>
  if ('last' in o) return { last: o.last }
  const t = (v: unknown) => (typeof v === 'string' && !/^\d+$/.test(v) ? Date.parse(v) : typeof v === 'string' ? Number(v) : v)
  const from = t(o.from)
  // an open end means now
  const to = o.to === undefined || o.to === null || o.to === 'now' ? now : t(o.to)
  return { from, to }
}

const NUMERIC = /^-?\d+(\.\d+)?$/

function tidyFilter(signal: string, f: unknown): unknown {
  if (!f || typeof f !== 'object') return f
  const x = { ...(f as Record<string, unknown>) }
  if (x.value === null) delete x.value
  // eq/neq with a list mean in/not_in; in with one value means a list of one
  if (Array.isArray(x.value) && x.op === 'eq') x.op = 'in'
  if (Array.isArray(x.value) && x.op === 'neq') x.op = 'not_in'
  if ((x.op === 'in' || x.op === 'not_in') && x.value !== undefined && !Array.isArray(x.value)) x.value = [x.value]
  if (x.op === 'exists' && (x.value === 'true' || x.value === 'false')) x.value = x.value === 'true'
  const cols = (COLUMNS as Record<string, Record<string, string>>)[signal]
  const kind = cols && typeof x.field === 'string' && Object.hasOwn(cols, x.field) ? cols[x.field] : null
  const num = (v: unknown) => (typeof v === 'string' && NUMERIC.test(v.trim()) ? Number(v) : v)
  if (kind === 'number') x.value = Array.isArray(x.value) ? x.value.map(num) : num(x.value)
  if (x.value === undefined) delete x.value
  return x
}

/** Validates tidied arguments as an Explorer query (logs or spans). */
export function validate(input: Record<string, unknown>): { ok: true; query: Omit<Query, 'limit'> } | { ok: false; issues: Issue[] } {
  if (input.signal !== 'logs' && input.signal !== 'spans') return { ok: false, issues: [{ path: 'signal', message: 'must be "logs" or "spans"' }] }
  const p = querySchema.safeParse(input)
  if (!p.success) return { ok: false, issues: p.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }
  const { limit: _limit, ...query } = p.data
  return { ok: true, query }
}

const issueText = (is: Issue[]) => is.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))

/** The first JSON object in text (a model that answered in prose or a code block instead of the tool). */
export function jsonInText(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

type Attempt = { ok: true; query: Omit<Query, 'limit'>; explanation?: string } | { ok: false; issues: Issue[]; said: string } | { ok: false; refused: string }

async function attempt(run: RunModel, model: string, messages: ChatMessage[], now: number): Promise<Attempt & { ms: number }> {
  const r = await run({ model, messages, tools: [buildQueryTool()], toolChoice: { name: TOOL_NAME } })
  const call = r.toolCalls.find((c) => c.name === TOOL_NAME) ?? r.toolCalls[0]
  const args = call ? call.arguments : jsonInText(r.text)
  const said = call ? JSON.stringify(call.arguments) : r.text
  if (args === undefined) return { ok: false, issues: [{ path: '', message: `no ${TOOL_NAME} call` }], said, ms: r.ms }
  const t = tidyArgs(args, now)
  if ('refused' in t) return { ok: false, refused: t.refused, ms: r.ms }
  if ('error' in t) return { ok: false, issues: [{ path: '', message: t.error }], said, ms: r.ms }
  const v = validate(t.input)
  return v.ok ? { ok: true, query: v.query, ...(t.explanation && { explanation: t.explanation }), ms: r.ms } : { ok: false, issues: v.issues, said, ms: r.ms }
}

/** Asks, validates, repairs once. Model errors (ModelError) propagate to the caller. */
export async function ask(run: RunModel, model: string, input: PromptInput): Promise<AskResult> {
  const messages = buildMessages(input)
  const first = await attempt(run, model, messages, input.now)
  if (first.ok) return { ok: true, query: first.query, ...(first.explanation && { explanation: first.explanation }), outcome: 'ok', ms: first.ms }
  // the model says the question isn't one for this data: its reason, no repair
  if ('refused' in first) return { ok: false, reason: first.refused, issues: [], outcome: 'refused', ms: first.ms }
  const repair: ChatMessage[] = [
    ...messages,
    { role: 'assistant', content: first.said.slice(0, 4000) || '(no answer)' },
    {
      role: 'user',
      content: `That was not a valid ${TOOL_NAME} call:\n${issueText(first.issues).map((i) => '- ' + i).join('\n')}\nCall ${TOOL_NAME} again with a corrected query for the same question. Use only the fields listed.`,
    },
  ]
  const second = await attempt(run, model, repair, input.now)
  const ms = first.ms + second.ms
  if (second.ok) return { ok: true, query: second.query, ...(second.explanation && { explanation: second.explanation }), outcome: 'repaired', ms }
  if ('refused' in second) return { ok: false, reason: second.refused, issues: issueText(first.issues), outcome: 'refused', ms }
  return { ok: false, reason: friendlyReason(second.issues), issues: issueText(second.issues), outcome: 'failed', ms }
}

/** A plain reason for the UI. */
export function friendlyReason(issues: Issue[]): string {
  const unknown = issues.map((i) => /^unknown field (.+)$/.exec(i.message)?.[1]).filter(Boolean)
  if (unknown.length) return `It mentions a field that doesn't exist here (${unknown.slice(0, 3).join(', ')}). Try naming a field, service or route you can see.`
  if (issues.some((i) => i.path.startsWith('timeRange'))) return "The time range couldn't be worked out. Try \"last 2 hours\" or \"since 9am\"."
  if (issues.some((i) => i.message.startsWith('no '))) return "That couldn't be turned into a query. Try describing the events, a service or a time range."
  return "That couldn't be turned into a valid query. Try rephrasing it, or build it with the filters."
}

export type { AskSignal }
