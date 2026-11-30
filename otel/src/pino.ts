// pino → houston. `pinoTransmit(houston)` is a value for pino's `browser.transmit`, which pino's browser build (the
// one a Worker bundle gets) calls for every log call at or above its level. `pinoStream(houston)` is a destination
// for pino's Node build, which writes each call to it as one JSON line, synchronously. No pino import.
import { exceptionAttributes, flattenInto, withoutBoundValues } from './attributes.ts'
import type { Houston } from './houston.ts'
import { type Attributes, SEVERITY_NUMBER, type SeverityName } from './otlp.ts'

/** The shape pino's browser build hands `transmit.send`. */
export interface PinoLogEvent {
  ts: number | string
  messages: unknown[]
  bindings: Record<string, unknown>[]
  level: { label: string; value: number }
}

export interface PinoTransmitOptions {
  /** pino's `transmit.level`; defaults to the logger's own level. */
  level?: string
  /** Field names to leave out (ones already on the resource, say). */
  omit?: string[]
}

/** One pino call as a houston log record. */
export interface PinoRecord {
  severity: SeverityName
  message: string
  attributes: Attributes
  time?: number
}

const SEVERITIES = new Set<string>(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])

const severityOf = (label: string): SeverityName => (SEVERITIES.has(label) ? (label as SeverityName) : 'info')

function timeOf(ts: number | string): number | undefined {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts
  if (typeof ts === 'string') {
    // pino's time functions return `,"time":…` fragments in Node and plain values in the browser
    const raw = ts.replace(/^,"time":/, '').replace(/^"|"$/g, '')
    const n = Number(raw)
    if (Number.isFinite(n) && raw !== '') return n
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** pino's `printf`-ish substitution of `%s %d %i %f %o %O %j` from the args after the message. */
function format(message: string, args: unknown[]): string {
  let i = 0
  const out = message.replace(/%[sdifoOj%]/g, (token) => {
    if (token === '%%') return '%'
    if (i >= args.length) return token
    const arg = args[i++]
    if (token === '%d' || token === '%i' || token === '%f') return String(Number(arg))
    if (typeof arg === 'string') return arg
    try {
      return JSON.stringify(arg)
    } catch {
      return String(arg)
    }
  })
  const rest = args.slice(i).map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
  return rest.length > 0 ? `${out} ${rest.join(' ')}` : out
}

/**
 * One pino call as a record: the message is the body, child bindings and the merge object become dotted
 * attributes, `err` becomes `exception.*`. Pure.
 */
export function fromPinoEvent(event: PinoLogEvent, omit: ReadonlySet<string> = new Set()): PinoRecord {
  const attributes: Attributes = {}
  const add = (fields: Record<string, unknown>) => {
    const kept: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(fields)) {
      if (!omit.has(key) && key !== 'msg' && key !== 'level' && key !== 'time') kept[key] = value
    }
    flattenInto(attributes, '', kept)
  }
  for (const binding of event.bindings) if (binding && typeof binding === 'object') add(binding)

  const args = [...event.messages]
  let message = ''
  let error: unknown
  const first = args[0]
  if (first instanceof Error) {
    error = args.shift()
  } else if (first && typeof first === 'object') {
    const fields = args.shift() as Record<string, unknown>
    if (typeof fields.msg === 'string') message = fields.msg
    add(fields)
  }
  if (typeof args[0] === 'string') message = format(args.shift() as string, args)
  if (error !== undefined) {
    Object.assign(attributes, exceptionAttributes(error))
    if (!message) message = withoutBoundValues(error instanceof Error ? error.message : String(error))
  }
  return { severity: severityOf(event.level.label), message, attributes, time: timeOf(event.ts) }
}

/**
 * The `browser.transmit` value for pino: each call becomes one houston log record, correlated with the active
 * span. Pair it with `browser: { asObject: true }` and pino's `stdSerializers.err` for `err`. Never throws.
 */
export function pinoTransmit(
  houston: Houston | (() => Houston),
  options: PinoTransmitOptions = {},
): { level?: string; send: (level: string, event: PinoLogEvent) => void } {
  const omit = new Set(options.omit ?? [])
  return {
    ...(options.level && { level: options.level }),
    send(_level, event) {
      try {
        const h = typeof houston === 'function' ? houston() : houston
        if (!h.enabled) return
        const record = fromPinoEvent(event, omit)
        h.log.emit(record.severity, record.message, record.attributes, { time: record.time })
      } catch {
        // a log line never throws into the code that wrote it
      }
    },
  }
}

/** A pino level (number or label) as a severity: the nearest default level at or below it. */
function severityOfLevel(level: unknown): SeverityName {
  if (typeof level === 'string') return severityOf(level)
  if (typeof level !== 'number' || !Number.isFinite(level)) return 'info'
  if (level >= 60) return 'fatal'
  if (level >= 50) return 'error'
  if (level >= 40) return 'warn'
  if (level >= 30) return 'info'
  if (level >= 20) return 'debug'
  return 'trace'
}

export interface PinoStreamOptions {
  /** Lines below this pino level (label or number) are dropped. Default: every line the logger writes. */
  level?: string | number
  /** Field names to leave out. Default `['pid', 'hostname']` (the same on every line); a list replaces it. */
  omit?: string[]
  /** pino's `messageKey`. Default `msg`. */
  messageKey?: string
}

/** What `pinoStream` returns: enough of a destination stream for `pino(options, stream)` and `pino.multistream`. */
export interface PinoDestination {
  write(line: string): boolean
}

/**
 * One JSON line from pino's Node build as a record, or null if it isn't one: the message is the body, `level`
 * the severity, `time` the time, `err` (pino's `stdSerializers.err` shape) `exception.*`, the rest dotted
 * attributes. Pure.
 */
export function fromPinoLine(line: string, omit: ReadonlySet<string> = new Set(['pid', 'hostname']), messageKey = 'msg'): PinoRecord | null {
  let fields: unknown
  try {
    fields = JSON.parse(line)
  } catch {
    return null
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null
  const { level, time, [messageKey]: msg, ...rest } = fields as Record<string, unknown>
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rest)) if (!omit.has(key)) kept[key] = value
  const attributes: Attributes = {}
  flattenInto(attributes, '', kept)
  let message = typeof msg === 'string' ? msg : ''
  const err = (rest.err ?? rest.error) as { message?: unknown } | undefined
  // `logger.error(err)` copies the error's message into msg: cut an ORM's params line there too
  if (err && typeof err === 'object' && typeof err.message === 'string') message = withoutBoundValues(message || err.message)
  const at = typeof time === 'number' || typeof time === 'string' ? timeOf(time) : undefined
  return { severity: severityOfLevel(level), message, attributes, ...(at !== undefined && { time: at }) }
}

/**
 * A pino destination for the Node build: each line becomes one houston log record, correlated with the active
 * span. pino writes to it synchronously inside the log call, so the span is the caller's. Pass it to
 * `pino(options, pinoStream(h))` or as one entry of `pino.multistream([...])` next to stdout; never as a
 * `pino.transport` target (a worker thread has no active span). Never throws.
 */
export function pinoStream(houston: Houston | (() => Houston), options: PinoStreamOptions = {}): PinoDestination {
  const omit = new Set(options.omit ?? ['pid', 'hostname'])
  // the level as a severity, so a line's level and the filter's are compared the same way
  const min = options.level === undefined ? undefined : SEVERITY_NUMBER[severityOfLevel(options.level)]
  return {
    write(chunk) {
      try {
        const h = typeof houston === 'function' ? houston() : houston
        if (!h.enabled) return true
        for (const line of String(chunk).split('\n')) {
          if (line.trim() === '') continue
          const record = fromPinoLine(line, omit, options.messageKey)
          if (!record || (min !== undefined && SEVERITY_NUMBER[record.severity] < min)) continue
          h.log.emit(record.severity, record.message, record.attributes, { time: record.time })
        }
      } catch {
        // a log line never throws into the code that wrote it
      }
      return true
    },
  }
}
