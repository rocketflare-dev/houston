// `./genai`: model and tool calls as `gen_ai.*` spans in the request's trace, attributes only. Prompts,
// completions, tool arguments and results are never sent: content-looking keys are dropped from every
// attribute set this module writes, and a foreign tracer's events (where content lives) are not forwarded.
import { errorMessage, truncate, withoutBoundValues } from './attributes.ts'
import type { Houston, Span } from './houston.ts'
import { isSpanId, isTraceId, parseTraceparent, type SpanContext } from './ids.ts'
import type { Attributes, AttributeValue, SpanData, SpanKindName } from './otlp.ts'

/** What a model call asks for. */
export interface GenAiRequest {
  /** `gen_ai.operation.name`: `chat` (default), `embeddings`, `text_completion`, `generate_content`, `execute_tool`, … */
  operation?: string
  /** `gen_ai.provider.name`: `anthropic`, `openai`, `gcp.gemini`, `cloudflare.workers_ai`, … */
  provider: string
  /** `gen_ai.request.model`. */
  model: string
  /** `gen_ai.request.max_tokens`. */
  maxTokens?: number
  /** `gen_ai.request.temperature`. */
  temperature?: number
  /** Extra attributes (content-looking keys are dropped). */
  attributes?: Attributes
}

/** What a model call answered (counts and ids only). */
export interface GenAiResponse {
  /** `gen_ai.response.model`, when the provider reports a specific one. */
  responseModel?: string
  /** `gen_ai.response.id`. */
  responseId?: string
  /** `gen_ai.usage.input_tokens`. */
  inputTokens?: number
  /** `gen_ai.usage.output_tokens`. */
  outputTokens?: number
  /** `gen_ai.response.finish_reasons`. */
  finishReasons?: string[]
  /** Extra attributes (content-looking keys are dropped). */
  attributes?: Attributes
}

// a key with one of these dot-separated segments can carry a prompt, completion or tool I/O
const CONTENT_SEGMENT =
  /(?:^|\.)(?:input|output|inputs|outputs|prompt|prompts|completion|completions|messages|input_messages|output_messages|system_instructions|instructions|content|contents|arguments|result|results|text|query|documents|definitions|choice|choices)(?:\.|$)/i

/** True for attribute keys that can carry content (`gen_ai.input.messages`, `input.value`, `llm.prompts.0`, …). */
export function isContentAttribute(key: string): boolean {
  if (/(?:^|\.)token_count(?:\.|$)|_tokens(?:\.|$)/.test(key)) return false // counts (`llm.token_count.prompt`)
  return CONTENT_SEGMENT.test(key)
}

function withoutContent(attributes: Record<string, unknown> | undefined, keep: (key: string) => boolean = () => true): Attributes {
  const out: Attributes = {}
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (isContentAttribute(key) || !keep(key)) continue
    const v = attributeValue(value)
    if (v !== undefined) out[key] = v
  }
  return out
}

function attributeValue(value: unknown): AttributeValue | undefined {
  if (typeof value === 'string') return truncate(value, 1_024)
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'boolean') return value
  if (Array.isArray(value) && value.length > 0) {
    if (value.every((v) => typeof v === 'string')) return (value as string[]).map((v) => truncate(v, 1_024))
    if (value.every((v) => typeof v === 'number' && Number.isFinite(v))) return value as number[]
    if (value.every((v) => typeof v === 'boolean')) return value as boolean[]
  }
  return undefined
}

/** The `gen_ai.*` attributes of a call, request and response together. Pure; never includes content. */
export function genAiAttributes(request: GenAiRequest, response: GenAiResponse = {}): Attributes {
  return {
    ...withoutContent(request.attributes),
    ...withoutContent(response.attributes),
    'gen_ai.operation.name': request.operation ?? 'chat',
    'gen_ai.provider.name': request.provider,
    'gen_ai.request.model': request.model,
    'gen_ai.request.max_tokens': request.maxTokens,
    'gen_ai.request.temperature': request.temperature,
    'gen_ai.response.model': response.responseModel,
    'gen_ai.response.id': response.responseId,
    'gen_ai.usage.input_tokens': response.inputTokens,
    'gen_ai.usage.output_tokens': response.outputTokens,
    'gen_ai.response.finish_reasons': response.finishReasons?.length ? response.finishReasons : undefined,
  }
}

const spanName = (request: GenAiRequest) => `${request.operation ?? 'chat'} ${request.model}`

function failed(span: Span, error: unknown): void {
  const code = (error as { code?: unknown; status?: unknown } | null)?.code
  const type = typeof code === 'string' ? code : error instanceof Error ? error.name : 'Error'
  const message = errorMessage(error)
  span.setAttribute('error.type', type)
  span.addEvent('exception', { 'exception.type': type, 'exception.message': message })
  span.setStatus('error', message)
}

/** The span of a call in progress: set what the response says as soon as you know it (a stream's last chunk). */
export interface GenAiCall {
  readonly span: Span
  setResponse(response: GenAiResponse): void
}

/**
 * Run one model call under a CLIENT `<operation> <model>` span, a child of the active span. `describe` reads
 * the response's counts off the result (or call `call.setResponse` inside `run`). A throw marks the span ERROR
 * and is rethrown; the call's own result always reaches the caller.
 */
export async function traceGenAi<T>(
  houston: Houston,
  request: GenAiRequest,
  run: (call: GenAiCall) => Promise<T> | T,
  describe?: (result: T) => GenAiResponse,
): Promise<T> {
  if (!houston.enabled) return run({ span: houston.startSpan(''), setResponse() {} })
  const span = houston.startSpan(spanName(request), { kind: 'client', attributes: genAiAttributes(request) })
  const call: GenAiCall = {
    span,
    setResponse(response) {
      try {
        span.setAttributes(genAiAttributes(request, response))
      } catch {
        // best effort
      }
    },
  }
  try {
    const result = await houston.withSpan(span, () => run(call))
    if (describe) {
      try {
        call.setResponse(describe(result))
      } catch {
        // best effort
      }
    }
    return result
  } catch (error) {
    failed(span, error)
    throw error
  } finally {
    span.end()
  }
}

/** A finished call for `recordGenAi`. */
export interface GenAiRecord extends GenAiRequest, GenAiResponse {
  /** Epoch ms or a Date. */
  startTime: number | Date
  /** Epoch ms or a Date; defaults to now. */
  endTime?: number | Date
  /** The call failed with this. */
  error?: unknown
}

const ms = (t: number | Date) => (t instanceof Date ? t.getTime() : t)

/** Record a call that already happened as a CLIENT span under the active span. */
export function recordGenAi(houston: Houston, record: GenAiRecord): void {
  if (!houston.enabled) return
  try {
    const span = houston.startSpan(spanName(record), { kind: 'client', startTime: ms(record.startTime), attributes: genAiAttributes(record, record) })
    if (record.error !== undefined) failed(span, record.error)
    span.end(record.endTime === undefined ? undefined : ms(record.endTime))
  } catch {
    // best effort
  }
}

/** A finished span from another tracer. Anything else on it (content, events) is never read. */
export interface ForeignSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  /** An OTLP kind name, or the tracer's own (`llm`, `embedding` → client; others → internal). */
  kind?: string
  startTime: number | Date
  endTime: number | Date
  /** `error` → ERROR; anything else is UNSET. */
  status?: string
  statusMessage?: string
  attributes?: Record<string, unknown>
}

export interface GenAiSinkOptions {
  /**
   * Where the foreign trace hangs: its root spans become children of this span (and the whole trace takes its
   * trace id). Default: the span active when the sink was made, else when it's called. `null` keeps the
   * foreign trace as it is. A function is read on every call.
   */
  parent?: SpanContext | string | null | (() => SpanContext | string | null | undefined)
  /** Map a foreign span's kind. */
  kind?: (span: ForeignSpan) => SpanKindName
  /** Keep only attributes this says yes to (content-looking keys are dropped whatever it says). */
  keep?: (key: string) => boolean
}

const KINDS = new Set(['internal', 'server', 'client', 'producer', 'consumer'])
const CLIENT_OPERATIONS = new Set(['chat', 'text_completion', 'generate_content', 'embeddings'])

function defaultKind(span: ForeignSpan): SpanKindName {
  const kind = span.kind?.toLowerCase()
  if (kind && KINDS.has(kind)) return kind as SpanKindName
  if (kind === 'llm' || kind === 'embedding' || kind === 'generation') return 'client'
  return CLIENT_OPERATIONS.has(String(span.attributes?.['gen_ai.operation.name'])) ? 'client' : 'internal'
}

/** A foreign span as houston span data: ids lowercased, content-looking attributes and all events dropped. Null if its ids are bad. */
export function toHoustonSpan(span: ForeignSpan, options: Pick<GenAiSinkOptions, 'kind' | 'keep'> = {}): SpanData | null {
  const traceId = span.traceId.toLowerCase()
  const spanId = span.spanId.toLowerCase()
  if (!isTraceId(traceId) || !isSpanId(spanId)) return null
  const parentSpanId = span.parentSpanId?.toLowerCase()
  const error = span.status === 'error'
  return {
    traceId,
    spanId,
    ...(parentSpanId && isSpanId(parentSpanId) && { parentSpanId }),
    name: span.name,
    kind: (options.kind ?? defaultKind)(span),
    startTime: ms(span.startTime),
    endTime: ms(span.endTime),
    status: error ? 'error' : 'unset',
    ...(error && span.statusMessage && { statusMessage: truncate(withoutBoundValues(span.statusMessage), 500) }),
    attributes: withoutContent(span.attributes, options.keep),
    events: [],
  }
}

function contextOf(parent: SpanContext | string | null | undefined): SpanContext | null | undefined {
  if (parent === null || parent === undefined) return parent
  if (typeof parent === 'string') return parseTraceparent(parent)
  return isTraceId(parent.traceId) && isSpanId(parent.spanId) ? { traceId: parent.traceId, spanId: parent.spanId } : undefined
}

/** Hang each foreign trace's roots under `parent` and move the trace to its trace id. Pure. */
export function reparent(spans: SpanData[], parent: SpanContext): SpanData[] {
  const moved = new Map<string, string>()
  for (const s of spans) if (!s.parentSpanId) moved.set(s.traceId, parent.traceId)
  return spans.map((s) => {
    if (!moved.has(s.traceId)) return s
    return { ...s, traceId: parent.traceId, ...(!s.parentSpanId && s.spanId !== parent.spanId && { parentSpanId: parent.spanId }) }
  })
}

/**
 * A sink for an existing AI tracer: `(spans) => Promise<void>` that sends its finished spans to houston without
 * content, as children of the request (or step) span. Make it per invocation, or pass `parent`. To have the
 * tracer start its traces in houston's trace instead, give it `houston.activeSpan()`'s ids as its parent.
 * Never rejects.
 */
export function genAiSpanSink(houston: Houston, options: GenAiSinkOptions = {}): (spans: ForeignSpan[]) => Promise<void> {
  if (!houston.enabled) return async () => {}
  const active = houston.activeSpan()
  const made = options.parent !== undefined ? options.parent : active?.isRecording ? { traceId: active.traceId, spanId: active.spanId } : undefined
  return async (spans) => {
    try {
      const given = typeof made === 'function' ? made() : made
      let parent = contextOf(given)
      if (parent === undefined && given === undefined) {
        const now = houston.activeSpan()
        parent = now?.isRecording ? { traceId: now.traceId, spanId: now.spanId } : undefined
      }
      const data = spans.map((s) => toHoustonSpan(s, options)).filter((s): s is SpanData => s !== null)
      await houston.exportSpans(parent ? reparent(data, parent) : data)
    } catch {
      // never into the tracer
    }
  }
}
