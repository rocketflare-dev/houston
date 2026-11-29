// Every model call goes through runModel. It dispatches on the model id's prefix; v1 runs `@cf/` ids on the
// Workers AI binding. Callers pass messages and tools, and get back a normalised result: text and tool calls whose
// arguments are always parsed (objects), whatever shape the model answered in. Multi-turn tool use: an assistant
// message carries the tool calls it made (with their ids), and a `tool` message answers one of them.

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string }
export type Tool = { name: string; description: string; parameters: Record<string, unknown> }
/** auto: the model decides; required: some tool; a name: that tool. */
export type ToolChoice = 'auto' | 'required' | { name: string }

export type ModelRequest = { model: string; messages: ChatMessage[]; tools?: Tool[]; toolChoice?: ToolChoice; maxTokens?: number; temperature?: number }
/** `id` as the model gave it (absent in some shapes): an answer to the call quotes it. */
export type ToolCall = { id?: string; name: string; arguments: unknown }
export type Usage = { inputTokens?: number; outputTokens?: number }
/** `finish`: why the model stopped, normalised: stop, tool_calls or length (cut off by maxTokens). */
export type Finish = 'stop' | 'tool_calls' | 'length'
export type ModelResult = { model: string; text: string; toolCalls: ToolCall[]; ms: number; finish?: Finish; usage?: Usage }

export type ModelErrorKind = 'unsupported_model' | 'not_configured' | 'unavailable' | 'bad_response'
export class ModelError extends Error {
  constructor(
    readonly kind: ModelErrorKind,
    message: string,
    readonly ms = 0,
  ) {
    super(message)
  }
}

export type ModelEnv = { AI?: Pick<Ai, 'run'> }
export type RunModel = (req: ModelRequest) => Promise<ModelResult>

/** Providers by id prefix. Add one here (and its binding or key in ModelEnv) to support more models. */
const PROVIDERS: { prefix: string; run(env: ModelEnv, req: ModelRequest): Promise<Omit<ModelResult, 'ms' | 'model'>> }[] = [{ prefix: '@cf/', run: workersAi }]

export async function runModel(env: ModelEnv, req: ModelRequest): Promise<ModelResult> {
  const p = PROVIDERS.find((x) => req.model.startsWith(x.prefix))
  if (!p) throw new ModelError('unsupported_model', `model ${req.model} is not supported (supported prefixes: ${PROVIDERS.map((x) => x.prefix).join(', ')})`)
  const t0 = Date.now()
  try {
    return { ...(await p.run(env, req)), model: req.model, ms: Date.now() - t0 }
  } catch (e) {
    if (e instanceof ModelError) throw new ModelError(e.kind, e.message, Date.now() - t0)
    throw new ModelError('unavailable', (e as Error)?.message ?? String(e), Date.now() - t0)
  }
}

/** A runModel bound to an env: what callers take, so tests can pass a fake. */
export const modelRunner =
  (env: ModelEnv): RunModel =>
  (req) =>
    runModel(env, req)

// --- Workers AI ---

async function workersAi(env: ModelEnv, req: ModelRequest) {
  if (!env.AI) throw new ModelError('not_configured', 'the AI binding is missing')
  const input: Record<string, unknown> = {
    messages: req.messages.map(wireMessage),
    max_tokens: req.maxTokens ?? 1500,
    temperature: req.temperature ?? 0,
  }
  if (req.tools?.length) {
    input.tools = req.tools.map((t) => ({ type: 'function', function: t }))
    if (req.toolChoice) input.tool_choice = typeof req.toolChoice === 'string' ? req.toolChoice : { type: 'function', function: { name: req.toolChoice.name } }
  }
  // the binding's types are per model id; ours is a var
  const out = await (env.AI.run as (model: string, input: unknown) => Promise<unknown>)(req.model, input)
  return normaliseWorkersAi(out)
}

/** A message in the OpenAI-style chat shape every Workers AI tool-calling model takes. */
function wireMessage(m: ChatMessage): Record<string, unknown> {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content }
  if (m.role === 'assistant' && m.toolCalls?.length)
    return {
      role: 'assistant',
      content: m.content,
      tool_calls: m.toolCalls.map((c, i) => ({ id: c.id ?? `call_${i}`, type: 'function', function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) } })),
    }
  return { role: m.role, content: m.content }
}

/**
 * Workers AI answers in one of three shapes: OpenAI-style `{choices: [{message: {content, tool_calls}}]}` (arguments a
 * JSON string, `finish_reason`, `usage`; most models now), `{response, tool_calls: [{name, arguments}]}` (arguments an
 * object, or `{function: {…}}`; no ids), or the Responses shape (`{output: [{type: 'function_call', call_id, name,
 * arguments}, {type: 'message', content: [{type: 'output_text', text}]}]}`, gpt-oss given `input`). Calls without an id
 * get `call_<n>`, so a multi-turn caller can always answer them.
 */
export function normaliseWorkersAi(out: unknown): { text: string; toolCalls: ToolCall[]; finish?: Finish; usage?: Usage } {
  if (!out || typeof out !== 'object') throw new ModelError('bad_response', 'empty answer')
  const o = out as Record<string, unknown>
  if (Array.isArray(o.output) && !o.choices) return normaliseResponses(o)
  const choice = Array.isArray(o.choices) ? (o.choices[0] as Record<string, unknown> | undefined) : undefined
  const msg = (choice?.message ?? {}) as Record<string, unknown>
  const text = typeof msg.content === 'string' ? msg.content : typeof o.response === 'string' ? o.response : o.response && typeof o.response === 'object' ? JSON.stringify(o.response) : ''
  // the choices' calls carry ids; some models repeat them at the top level without
  const raw = (Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : Array.isArray(o.tool_calls) ? o.tool_calls : []) as unknown[]
  const toolCalls: ToolCall[] = []
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue
    const fn = ((c as Record<string, unknown>).function ?? c) as Record<string, unknown>
    if (typeof fn.name !== 'string') continue
    const id = (c as Record<string, unknown>).id
    toolCalls.push({ ...(typeof id === 'string' && id && { id }), name: fn.name, arguments: parseArgs(fn.arguments) })
  }
  return withIds({ text, toolCalls, finish: finishOf(choice?.finish_reason, toolCalls), usage: usageOf(o.usage) })
}

function normaliseResponses(o: Record<string, unknown>) {
  let text = ''
  const toolCalls: ToolCall[] = []
  for (const item of o.output as Record<string, unknown>[]) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'function_call' && typeof item.name === 'string') {
      const id = item.call_id ?? item.id
      toolCalls.push({ ...(typeof id === 'string' && id && { id }), name: item.name, arguments: parseArgs(item.arguments) })
    } else if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content as Record<string, unknown>[]) if (part?.type === 'output_text' && typeof part.text === 'string') text += part.text
    }
  }
  const incomplete = o.status === 'incomplete' && (o.incomplete_details as { reason?: string } | undefined)?.reason === 'max_output_tokens'
  return withIds({ text, toolCalls, finish: incomplete ? 'length' : finishOf(undefined, toolCalls), usage: usageOf(o.usage) })
}

function finishOf(reason: unknown, calls: ToolCall[]): Finish {
  if (calls.length) return 'tool_calls'
  return reason === 'length' ? 'length' : 'stop'
}

function usageOf(u: unknown): Usage | undefined {
  if (!u || typeof u !== 'object') return undefined
  const x = u as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const inputTokens = n(x.prompt_tokens) ?? n(x.input_tokens)
  const outputTokens = n(x.completion_tokens) ?? n(x.output_tokens)
  return inputTokens === undefined && outputTokens === undefined ? undefined : { inputTokens, outputTokens }
}

/** Ids for calls that came without one, unique within the answer. */
function withIds<T extends { toolCalls: ToolCall[] }>(r: T): T {
  const used = new Set(r.toolCalls.map((c) => c.id).filter(Boolean))
  let n = 0
  for (const c of r.toolCalls) {
    if (c.id) continue
    while (used.has(`call_${n}`)) n++
    c.id = `call_${n++}`
  }
  return r
}

const parseArgs = (a: unknown): unknown => {
  if (typeof a !== 'string') return a ?? {}
  try {
    return JSON.parse(a)
  } catch {
    return keyValueArgs(a) ?? a // left as text: the caller's validation says what's wrong
  }
}

/** Some models' native call format comes through unparsed: `<arg_key>k</arg_key><arg_value>v</arg_value>…` (values JSON or text). */
export function keyValueArgs(s: string): Record<string, unknown> | null {
  const re = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g
  const out: Record<string, unknown> = {}
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) {
    const v = m[2].trim()
    try {
      out[m[1].trim()] = JSON.parse(v)
    } catch {
      out[m[1].trim()] = v
    }
  }
  return Object.keys(out).length ? out : null
}
