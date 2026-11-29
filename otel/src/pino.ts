// pino → houston: `pinoTransmit(houston)` is a value for pino's `browser.transmit`, which pino's browser build (the
// one a Worker bundle gets) calls for every log call at or above its level. Node's pino ignores `browser.*`.
import { exceptionAttributes, flattenInto } from './attributes.ts'
import type { Houston } from './houston.ts'
import type { Attributes, SeverityName } from './otlp.ts'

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
    if (!message) message = error instanceof Error ? error.message : String(error)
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
