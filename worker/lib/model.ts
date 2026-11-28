// Every model call goes through runModel. It dispatches on the model id's prefix; v1 runs `@cf/` ids on the
// Workers AI binding. Callers pass messages and tools, and get back a normalised result: text and tool calls whose
// arguments are always parsed (objects), whatever shape the model answered in.

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }
export type Tool = { name: string; description: string; parameters: Record<string, unknown> }
/** auto: the model decides; required: some tool; a name: that tool. */
export type ToolChoice = 'auto' | 'required' | { name: string }

export type ModelRequest = { model: string; messages: ChatMessage[]; tools?: Tool[]; toolChoice?: ToolChoice; maxTokens?: number; temperature?: number }
export type ToolCall = { name: string; arguments: unknown }
export type ModelResult = { model: string; text: string; toolCalls: ToolCall[]; ms: number }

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
    messages: req.messages,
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

/**
 * Workers AI answers in one of two shapes: OpenAI-style `{choices: [{message: {content, tool_calls}}]}` (arguments a
 * JSON string), or `{response, tool_calls: [{name, arguments}]}` (arguments an object, or `{function: {…}}`).
 */
export function normaliseWorkersAi(out: unknown): { text: string; toolCalls: ToolCall[] } {
  if (!out || typeof out !== 'object') throw new ModelError('bad_response', 'empty answer')
  const o = out as Record<string, unknown>
  const choice = Array.isArray(o.choices) ? (o.choices[0] as Record<string, unknown> | undefined) : undefined
  const msg = (choice?.message ?? {}) as Record<string, unknown>
  const text = typeof msg.content === 'string' ? msg.content : typeof o.response === 'string' ? o.response : o.response && typeof o.response === 'object' ? JSON.stringify(o.response) : ''
  const raw = (Array.isArray(msg.tool_calls) ? msg.tool_calls : Array.isArray(o.tool_calls) ? o.tool_calls : []) as unknown[]
  const toolCalls: ToolCall[] = []
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue
    const fn = ((c as Record<string, unknown>).function ?? c) as Record<string, unknown>
    if (typeof fn.name !== 'string') continue
    toolCalls.push({ name: fn.name, arguments: parseArgs(fn.arguments) })
  }
  return { text, toolCalls }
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
