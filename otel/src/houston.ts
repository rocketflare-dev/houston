// `createHouston(options)`: logs and spans for one Worker or Node process, posted to houston as OTLP/HTTP JSON at the
// end of each invocation (`run`), in `waitUntil` or (`background`) the client's own bounded set of pending exports,
// with the metrics at most every `metricsIntervalMs`. The active span and invocation ride AsyncLocalStorage.
import { AsyncLocalStorage } from 'node:async_hooks'
import { errorMessage, exceptionAttributes, flattenInto, truncate } from './attributes.ts'
import { formatTraceparent, isSpanId, isTraceId, newSpanId, newTraceId, parseTraceparent, type SpanContext } from './ids.ts'
import {
  type Attributes,
  type AttributeValue,
  type LogData,
  logsRequest,
  metricsRequest,
  type OtlpScope,
  SEVERITY_NUMBER,
  type SeverityName,
  type SpanData,
  type SpanKindName,
  type SpanStatusCode,
  tracesRequest,
} from './otlp.ts'
import { createMetrics, type Metrics } from './metrics.ts'
import { type GenAiPricing, pricingLookup } from './pricing.ts'

/** `telemetry.sdk.name` and the instrumentation scope name. */
export const SDK_NAME = '@rocketflare/houston-otel'
/** `telemetry.sdk.version`; kept equal to package.json's version by a test. */
export const SDK_VERSION = '0.5.0'

/** What `createHouston` needs. `houstonOptionsFromEnv` builds it from a Worker's env. */
export interface HoustonOptions {
  /** houston's origin, e.g. `https://houston.example.com`; `/v1/logs`, `/v1/traces` and `/v1/metrics` are appended. */
  endpoint: string
  /** A houston ingest key, sent as `Authorization: Bearer …`. */
  apiKey: string
  /** `service.name`: what houston groups, colours and filters by. */
  serviceName: string
  /** `service.version`, e.g. the deployed commit or Worker version id. */
  serviceVersion?: string
  /** `deployment.environment.name`, e.g. `production`. */
  environment?: string
  /** Extra resource attributes on every record. */
  resource?: Attributes
  /** `false` gives the disabled instance even with an endpoint and key. Default true. */
  enabled?: boolean
  /** Whether `./sql` sends `db.query.text` (redacted) when an adapter isn't told. Default true. */
  dbQueryText?: boolean
  /**
   * Request, SQL and gen_ai durations, gen_ai tokens and cost as metrics, from the spans the client makes. `false`
   * records none. Default true.
   */
  metrics?: boolean
  /** Least ms between two metrics exports from one isolate. Default 10 000. */
  metricsIntervalMs?: number
  /** USD per 1M input and output tokens by model id, over the built-in table (`DEFAULT_GEN_AI_PRICING`). */
  genAiPricing?: GenAiPricing
  /** Log records below this are dropped. Default `trace` (everything). */
  minSeverity?: SeverityName
  /** Records per POST. Default 500. */
  maxBatchSize?: number
  /** Records one invocation (and the backlog) may hold; more are dropped. Default 5000. */
  maxQueueSize?: number
  /** Timeout per POST in ms. Default 10 000. */
  timeoutMs?: number
  /**
   * When a `run` has no `waitUntil` (Node, a test), hand its flush to the client's own pending set instead of
   * awaiting it, so the caller never waits on houston. `shutdown()` awaits what's pending. Default false.
   */
  background?: boolean
  /**
   * Background flushes in flight at once. Past it, a run's records join the backlog (capped at `maxQueueSize`) for
   * the next flush, so a dead endpoint can't grow memory. Default 16.
   */
  maxPendingFlushes?: number
  /** For tests and proxies; defaults to the global `fetch` (unwrapped, if `./fetch` patched it). */
  fetch?: typeof fetch
  /** Told about every failed export (the records are dropped). Must not log through houston itself. */
  onExportError?: (error: unknown, signal: Signal) => void
}

/** What a POST carries: `/v1/<signal>`. */
export type Signal = 'logs' | 'traces' | 'metrics'

/** How `startSpan` places and describes a new span. */
export interface StartSpanOptions {
  /** Default `internal`. */
  kind?: SpanKindName
  attributes?: Attributes
  /** Epoch ms; defaults to now. */
  startTime?: number
  /** The parent: a span or span context, a `traceparent` value, or `null` for a new trace. Defaults to the active span. */
  parent?: SpanContext | string | null
}

/** A span being recorded. Every method is safe after `end()` (it does nothing). */
export interface Span {
  readonly traceId: string
  readonly spanId: string
  /** False for the disabled instance's spans and once ended. */
  readonly isRecording: boolean
  setAttribute(key: string, value: AttributeValue | null | undefined): Span
  setAttributes(attributes: Attributes): Span
  addEvent(name: string, attributes?: Attributes, time?: number): Span
  /** An `exception` event with `exception.type`, `.message` and `.stacktrace`. Does not set the status. */
  recordException(error: unknown): Span
  setStatus(status: SpanStatusCode, message?: string): Span
  updateName(name: string): Span
  /** Records the span. Idempotent: only the first call counts. */
  end(endTime?: number): void
}

/** Structured log records, correlated with the active span. */
export interface Logger {
  trace(message: string, attributes?: Attributes): void
  debug(message: string, attributes?: Attributes): void
  info(message: string, attributes?: Attributes): void
  warn(message: string, attributes?: Attributes, error?: unknown): void
  error(message: string, attributes?: Attributes, error?: unknown): void
  fatal(message: string, attributes?: Attributes, error?: unknown): void
  /** The general form: `time` (epoch ms) defaults to now, `error` adds `exception.*`. */
  emit(severity: SeverityName, message: string, attributes?: Attributes, options?: { time?: number; error?: unknown; eventName?: string }): void
  /** A logger whose records all carry `attributes`. */
  child(attributes: Attributes): Logger
}

/** What `houston.event` takes besides the name and attributes. */
export interface EventOptions {
  /** Default `info`. Kept whatever `minSeverity` says. */
  severity?: SeverityName
  /** A line for people to read; the event has no body without it. */
  message?: string
  /** Adds `exception.*`. */
  error?: unknown
  /** Epoch ms; defaults to now. */
  time?: number
}

/** How `run` hands off its flush. */
export interface RunOptions {
  /**
   * `ctx.waitUntil` (bound): the flush is handed to it. Omitted, the flush is awaited before `run` settles, or with
   * `background: true` left pending in the client (see `shutdown`).
   */
  waitUntil?: (promise: Promise<unknown>) => void
}

/** One Worker's telemetry. Every method is safe to call anywhere and never throws because of export. */
export interface Houston {
  /** False when there is no endpoint or key (or `enabled: false`): everything is a no-op and nothing is fetched. */
  readonly enabled: boolean
  /** `HoustonOptions.dbQueryText`: the default for `./sql`'s `queryText`. */
  readonly dbQueryText: boolean
  readonly log: Logger
  /**
   * An event: a named occurrence (`order.placed`) with attributes, sent as a log record with an event name and tied to
   * the active span. Keep names to a fixed set and put ids and values in attributes. `minSeverity` never drops one.
   */
  event(name: string, attributes?: Attributes, options?: EventOptions): void
  /** A span, child of the active one unless `parent` says otherwise. It becomes active only inside `withSpan`. */
  startSpan(name: string, options?: StartSpanOptions): Span
  /** Run `fn` with `span` active, so logs and child spans inside it attach to it. */
  withSpan<T>(span: Span, fn: () => T): T
  /** Start a span, make it active for `fn` and end it; a throw is recorded, sets ERROR and is rethrown. */
  span<T>(name: string, fn: (span: Span) => Promise<T> | T, options?: StartSpanOptions): Promise<T>
  activeSpan(): Span | undefined
  /** The active span as a `traceparent` value, for an outbound call or a workflow payload. */
  traceparent(): string | undefined
  /** One invocation (a request, cron tick, queue batch or workflow step): what `fn` records is sent when it settles. */
  run<T>(fn: () => Promise<T> | T, options?: RunOptions): Promise<T>
  /** Send what the active invocation (or, outside one, the backlog) holds now, and the metrics. Never rejects. */
  flush(): Promise<void>
  /** Send finished spans recorded elsewhere (another tracer), now. Never rejects. */
  exportSpans(spans: SpanData[]): Promise<void>
  /**
   * Send the backlog and the metrics, then wait for every export in flight, at most `timeoutMs` (default 5000).
   * For a process that's stopping (SIGTERM). Idempotent (later calls get the first one's promise); never rejects.
   * The client keeps working after it.
   */
  shutdown(options?: { timeoutMs?: number }): Promise<void>
}

/** On a function `./fetch` made: the fetch it wraps, so the client's own POSTs bypass the tracing. */
export const UNTRACED_FETCH: unique symbol = Symbol.for('@rocketflare/houston-otel.untraced-fetch')

/** `fn` without the tracing `./fetch` wrapped around it. */
export function untracedFetch(fn: typeof fetch): typeof fetch {
  let current = fn
  for (let i = 0; i < 8; i++) {
    const inner = (current as { [UNTRACED_FETCH]?: typeof fetch })[UNTRACED_FETCH]
    if (typeof inner !== 'function') break
    current = inner
  }
  return current
}

interface Batch {
  logs: LogData[]
  spans: SpanData[]
  closed: boolean
}

interface Store {
  batch?: Batch
  span?: Span
}

/** Characters of SQL in one POST. */
const MAX_BATCH_SQL_CHARS = 3_000_000

const DEFAULTS = { maxBatchSize: 500, maxQueueSize: 5_000, timeoutMs: 10_000, metricsIntervalMs: 10_000, maxPendingFlushes: 16, shutdownTimeoutMs: 5_000 }
const ZERO_TRACE = '0'.repeat(32)
const ZERO_SPAN = '0'.repeat(16)

const noopSpan: Span = {
  traceId: ZERO_TRACE,
  spanId: ZERO_SPAN,
  isRecording: false,
  setAttribute: () => noopSpan,
  setAttributes: () => noopSpan,
  addEvent: () => noopSpan,
  recordException: () => noopSpan,
  setStatus: () => noopSpan,
  updateName: () => noopSpan,
  end() {},
}

const noopLogger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  emit() {},
  child: () => noopLogger,
}

/** The disabled instance: the same API, records nothing, sends nothing. */
export const disabledHouston: Houston = {
  enabled: false,
  dbQueryText: false,
  log: noopLogger,
  event() {},
  startSpan: () => noopSpan,
  withSpan: (_span, fn) => fn(),
  span: async (_name, fn) => fn(noopSpan),
  activeSpan: () => undefined,
  traceparent: () => undefined,
  run: async (fn) => fn(),
  flush: async () => {},
  exportSpans: async () => {},
  shutdown: async () => {},
}

// What the resource says about where it runs: Workers (`navigator.userAgent`), else Node, else nothing.
function runtimeAttributes(): Attributes {
  const g = globalThis as { navigator?: { userAgent?: unknown }; process?: { versions?: { node?: unknown } } }
  if (g.navigator?.userAgent === 'Cloudflare-Workers') {
    return { 'telemetry.sdk.language': 'webjs', 'cloud.provider': 'cloudflare', 'cloud.platform': 'cloudflare.workers' }
  }
  const node = g.process?.versions?.node
  if (typeof node === 'string') return { 'telemetry.sdk.language': 'nodejs', 'process.runtime.name': 'nodejs', 'process.runtime.version': node }
  return { 'telemetry.sdk.language': 'webjs' }
}

/** The resource every record carries: the `service.*` and `deployment.environment.name` keys houston promotes. */
export function resourceAttributes(options: HoustonOptions): Attributes {
  return {
    'service.name': options.serviceName,
    'service.version': options.serviceVersion,
    'deployment.environment.name': options.environment,
    'telemetry.sdk.name': SDK_NAME,
    'telemetry.sdk.version': SDK_VERSION,
    ...runtimeAttributes(),
    ...options.resource,
  }
}

function resolveParent(parent: StartSpanOptions['parent'], active: Span | undefined): SpanContext | null {
  if (parent === null) return null
  if (typeof parent === 'string') return parseTraceparent(parent)
  if (parent) return isTraceId(parent.traceId) && isSpanId(parent.spanId) ? { traceId: parent.traceId, spanId: parent.spanId } : null
  return active && active.traceId !== ZERO_TRACE ? active : null
}

/**
 * One Worker's telemetry. With no options, no endpoint or key, or `enabled: false`, this is `disabledHouston`.
 * Create it once per isolate (module scope or memoised per env) and wrap each invocation in `run`.
 */
export function createHouston(options: HoustonOptions | null | undefined): Houston {
  if (!options?.endpoint || !options.apiKey || options.enabled === false) return disabledHouston

  const base = options.endpoint.replace(/\/+$/, '')
  const resource = resourceAttributes(options)
  const scope: OtlpScope = { name: SDK_NAME, version: SDK_VERSION }
  const maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULTS.maxBatchSize)
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULTS.maxQueueSize)
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs
  const minSeverity = SEVERITY_NUMBER[options.minSeverity ?? 'trace']
  // the global fetch, resolved per call and unwrapped, so a patched `globalThis.fetch` never traces an export
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => untracedFetch(globalThis.fetch)(input, init))
  const background = options.background === true
  const maxPending = Math.max(1, options.maxPendingFlushes ?? DEFAULTS.maxPendingFlushes)
  const pending = new Set<Promise<void>>()
  let shutdownPromise: Promise<void> | undefined
  const store = new AsyncLocalStorage<Store>()
  const backlog: Batch = { logs: [], spans: [], closed: false }
  const metrics: Metrics | null = options.metrics === false ? null : createMetrics({ price: pricingLookup(options.genAiPricing) })
  const metricsInterval = Math.max(0, options.metricsIntervalMs ?? DEFAULTS.metricsIntervalMs)
  // the first flush in an isolate sends its metrics at once, so a Worker that serves one request still reports
  let metricsSentAt = -Infinity

  const reportError = (error: unknown, signal: Signal) => {
    try {
      options.onExportError?.(error, signal)
    } catch {
      // a reporter that throws is not an export failure
    }
  }

  // A record goes to the invocation it was made in, or to the backlog once that has flushed.
  const target = (batch: Batch | undefined): Batch => (batch && !batch.closed ? batch : backlog)
  const room = (b: Batch) => b.logs.length + b.spans.length < maxQueueSize
  const pushLog = (batch: Batch | undefined, log: LogData) => {
    const into = target(batch)
    if (room(into)) into.logs.push(log)
  }
  const pushSpan = (batch: Batch | undefined, span: SpanData) => {
    const into = target(batch)
    if (room(into)) into.spans.push(span)
  }

  const post = async (signal: Signal, body: unknown): Promise<void> => {
    try {
      const res = await fetchImpl(`${base}/v1/${signal}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify(body),
        signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        reportError(new Error(`houston ${signal}: HTTP ${res.status} ${truncate(text, 200)}`), signal)
      } else {
        await res.body?.cancel().catch(() => {}) // release the connection
      }
    } catch (error) {
      reportError(error, signal)
    }
  }

  const chunks = <T>(items: T[]): T[][] => {
    const out: T[][] = []
    let chars = 0
    for (const item of items) {
      // SQL is the one attribute that can take a batch past houston's 8 MiB body cap (JSON may double its length)
      const text = (item as { attributes?: Attributes }).attributes?.['db.query.text']
      const size = typeof text === 'string' ? text.length : 0
      const last = out[out.length - 1]
      if (last && last.length < maxBatchSize && chars + size <= MAX_BATCH_SQL_CHARS) {
        last.push(item)
        chars += size
      } else {
        out.push([item])
        chars = size
      }
    }
    return out
  }

  const send = async (logs: LogData[], spans: SpanData[], metricsBody?: unknown): Promise<void> => {
    const posts: Promise<void>[] = []
    for (const chunk of chunks(logs)) posts.push(post('logs', logsRequest(chunk, resource, scope)))
    for (const chunk of chunks(spans)) posts.push(post('traces', tracesRequest(chunk, resource, scope)))
    if (metricsBody) posts.push(post('metrics', metricsBody))
    await Promise.all(posts)
  }

  // the isolate's metrics since the last export, once the interval has passed (or `force`)
  const dueMetrics = (force: boolean): unknown => {
    try {
      if (!metrics?.pending) return undefined
      const now = Date.now()
      if (!force && now - metricsSentAt < metricsInterval) return undefined
      metricsSentAt = now
      return metricsRequest(metrics.collect(now), resource, scope)
    } catch {
      return undefined
    }
  }

  const drain = (batch: Batch, force = false): Promise<void> => {
    const logs = batch.logs.splice(0)
    const spans = batch.spans.splice(0)
    if (batch !== backlog) {
      logs.push(...backlog.logs.splice(0))
      spans.push(...backlog.spans.splice(0))
    }
    const metricsBody = dueMetrics(force)
    if (logs.length === 0 && spans.length === 0 && !metricsBody) return Promise.resolve()
    return track(send(logs, spans, metricsBody).catch(() => {}))
  }

  // every export in flight, so `shutdown` can wait for it and `background` can bound it
  const track = (p: Promise<void>): Promise<void> => {
    pending.add(p)
    void p.then(() => pending.delete(p))
    return p
  }

  // too many background flushes in flight: the records wait in the backlog for the next one
  const defer = (batch: Batch) => {
    for (const log of batch.logs.splice(0)) if (room(backlog)) backlog.logs.push(log)
    for (const span of batch.spans.splice(0)) if (room(backlog)) backlog.spans.push(span)
  }

  const makeSpan = (name: string, startOptions: StartSpanOptions = {}): Span => {
    const current = store.getStore()
    const batch = current?.batch
    const parent = resolveParent(startOptions.parent, current?.span)
    const data: SpanData = {
      traceId: parent?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      ...(parent && { parentSpanId: parent.spanId }),
      name,
      kind: startOptions.kind ?? 'internal',
      startTime: startOptions.startTime ?? Date.now(),
      endTime: 0,
      status: 'unset',
      attributes: { ...startOptions.attributes },
      events: [],
    }
    let ended = false
    const span: Span = {
      traceId: data.traceId,
      spanId: data.spanId,
      get isRecording() {
        return !ended
      },
      setAttribute(key, value) {
        if (!ended) data.attributes[key] = value
        return span
      },
      setAttributes(attributes) {
        if (!ended) Object.assign(data.attributes, attributes)
        return span
      },
      addEvent(eventName, attributes = {}, time = Date.now()) {
        if (!ended) data.events.push({ name: eventName, time, attributes })
        return span
      },
      recordException(error) {
        return span.addEvent('exception', exceptionAttributes(error))
      },
      setStatus(status, message) {
        if (ended) return span
        data.status = status
        data.statusMessage = status === 'error' ? message : undefined
        return span
      },
      updateName(next) {
        if (!ended) data.name = next
        return span
      },
      end(endTime) {
        if (ended) return
        ended = true
        data.endTime = endTime ?? Date.now()
        pushSpan(batch, data)
        if (metrics) {
          try {
            metrics.recordSpan(data)
          } catch {
            // a metric is never worth a throw
          }
        }
      },
    }
    return span
  }

  const record = (severity: SeverityName, message: string | undefined, attributes: Attributes | undefined, emitOptions: { time?: number; error?: unknown; eventName?: string }) => {
    const current = store.getStore()
    const span = current?.span
    pushLog(current?.batch, {
      time: emitOptions.time ?? Date.now(),
      severity,
      ...(message !== undefined && { body: truncate(message, 32_000) }),
      attributes: { ...plain(attributes), ...(emitOptions.error !== undefined && exceptionAttributes(emitOptions.error)) },
      ...(span && span.traceId !== ZERO_TRACE && { traceId: span.traceId, spanId: span.spanId }),
      ...(emitOptions.eventName && { eventName: emitOptions.eventName }),
    })
  }

  const emit: Logger['emit'] = (severity, message, attributes, emitOptions = {}) => {
    if (SEVERITY_NUMBER[severity] >= minSeverity) record(severity, message, attributes, emitOptions)
  }

  // not held to minSeverity: that's about log noise, and an event is asked for by name
  const event: Houston['event'] = (name, attributes, { severity = 'info', message, error, time } = {}) => {
    if (name) record(severity, message, attributes, { time, error, eventName: name })
  }

  const loggerWith = (bound: Attributes): Logger => {
    const at = (severity: SeverityName) => (message: string, attributes?: Attributes, error?: unknown) =>
      emit(severity, message, { ...bound, ...attributes }, { error })
    return {
      trace: at('trace'),
      debug: at('debug'),
      info: at('info'),
      warn: at('warn'),
      error: at('error'),
      fatal: at('fatal'),
      emit: (severity, message, attributes, emitOptions) => emit(severity, message, { ...bound, ...attributes }, emitOptions),
      child: (attributes) => loggerWith({ ...bound, ...attributes }),
    }
  }

  const withSpan = <T>(span: Span, fn: () => T): T => store.run({ batch: store.getStore()?.batch, span }, fn)

  return {
    enabled: true,
    dbQueryText: options.dbQueryText !== false,
    log: loggerWith({}),
    event,
    startSpan: makeSpan,
    withSpan,
    async span(name, fn, startOptions) {
      const span = makeSpan(name, startOptions)
      try {
        return await withSpan(span, () => fn(span))
      } catch (error) {
        span.recordException(error)
        span.setStatus('error', errorMessage(error))
        throw error
      } finally {
        span.end()
      }
    },
    activeSpan: () => store.getStore()?.span,
    traceparent() {
      const span = store.getStore()?.span
      return span && span.traceId !== ZERO_TRACE ? formatTraceparent(span) : undefined
    },
    async run(fn, runOptions = {}) {
      const batch: Batch = { logs: [], spans: [], closed: false }
      const finish = () => {
        batch.closed = true
        if (!runOptions.waitUntil && background && pending.size >= maxPending) {
          defer(batch)
          return Promise.resolve()
        }
        const flushing = drain(batch)
        if (runOptions.waitUntil) {
          try {
            runOptions.waitUntil(flushing)
            return Promise.resolve()
          } catch {
            // no usable waitUntil: background or await it instead
          }
        }
        return background ? Promise.resolve() : flushing
      }
      try {
        return await store.run({ batch, span: store.getStore()?.span }, fn)
      } finally {
        await finish()
      }
    },
    flush() {
      const batch = store.getStore()?.batch
      return drain(batch && !batch.closed ? batch : backlog, true)
    },
    exportSpans(spans) {
      if (spans.length === 0) return Promise.resolve()
      // foreign spans (a tracer's gen_ai spans through genAiSpanSink) feed the metrics too
      if (metrics) {
        for (const s of spans) {
          try {
            metrics.recordSpan(s)
          } catch {
            // a metric is never worth a throw
          }
        }
      }
      return track(send([], spans, dueMetrics(false)).catch(() => {}))
    },
    shutdown(shutdownOptions = {}) {
      shutdownPromise ??= (async () => {
        try {
          void drain(backlog, true)
          const waitMs = Math.max(0, shutdownOptions.timeoutMs ?? DEFAULTS.shutdownTimeoutMs)
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs)
            unref(timer)
          })
          await Promise.race([Promise.all([...pending]), timeout])
          clearTimeout(timer)
        } catch {
          // shutting down never throws
        }
      })()
      return shutdownPromise
    },
  }
}

/** Attributes as given, with any object an untyped caller put in flattened (`err` → `exception.*`). */
function plain(attributes: Attributes | undefined): Attributes | undefined {
  if (!attributes) return attributes
  const values = Object.values(attributes) as unknown[]
  if (!values.some((v) => v !== null && typeof v === 'object' && !Array.isArray(v))) return attributes
  const out: Attributes = {}
  flattenInto(out, '', attributes)
  return out
}

// a Node timer that never keeps the process alive on its own
const unref = (timer: unknown) => (timer as { unref?: () => void } | undefined)?.unref?.()

const OFF = /^(?:0|false|off|no|disabled?)$/i

/**
 * `HoustonOptions` from a Worker's env, or null (off) unless both `HOUSTON_OTLP_ENDPOINT` and `HOUSTON_API_KEY`
 * are set. `HOUSTON_ENABLED=false` (or `0`, `off`) turns it off with both set. `HOUSTON_SERVICE_NAME`,
 * `HOUSTON_SERVICE_VERSION` and `HOUSTON_ENVIRONMENT` override `defaults`; the version falls back to a
 * `CF_VERSION_METADATA` binding's id when there is one. `HOUSTON_DB_QUERY_TEXT=false` keeps SQL text out, and
 * `HOUSTON_METRICS=false` turns metrics off.
 */
export function houstonOptionsFromEnv(
  env: object,
  defaults: Partial<Omit<HoustonOptions, 'endpoint' | 'apiKey'>> = {},
): HoustonOptions | null {
  const vars = env as Record<string, unknown>
  const str = (key: string) => {
    const value = vars[key]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }
  const endpoint = str('HOUSTON_OTLP_ENDPOINT')
  const apiKey = str('HOUSTON_API_KEY')
  const enabled = str('HOUSTON_ENABLED')
  if (!endpoint || !apiKey || (enabled && OFF.test(enabled))) return null
  const metadata = vars.CF_VERSION_METADATA as { id?: unknown } | undefined
  const versionId = typeof metadata?.id === 'string' && metadata.id ? metadata.id : undefined
  const options: HoustonOptions = {
    ...defaults,
    endpoint,
    apiKey,
    serviceName: str('HOUSTON_SERVICE_NAME') ?? defaults.serviceName ?? 'unknown_service',
  }
  const serviceVersion = str('HOUSTON_SERVICE_VERSION') ?? defaults.serviceVersion ?? versionId
  const environment = str('HOUSTON_ENVIRONMENT') ?? defaults.environment
  const queryText = str('HOUSTON_DB_QUERY_TEXT')
  if (queryText) options.dbQueryText = !OFF.test(queryText)
  const metricsVar = str('HOUSTON_METRICS')
  if (metricsVar) options.metrics = !OFF.test(metricsVar)
  if (serviceVersion) options.serviceVersion = serviceVersion
  if (environment) options.environment = environment
  return options
}
