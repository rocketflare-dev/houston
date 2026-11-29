// Arbitrary values as OTLP attributes: nested objects flatten to dotted keys, errors to the `exception.*` semconv
// keys, anything else that is not a primitive to JSON. Strings are capped so one huge field can't blow a batch.
import type { Attributes, AttributeValue } from './otlp.ts'

const MAX_STRING = 8_192
const MAX_DEPTH = 4

/** `value` cut to `max` characters, an ellipsis marking the cut. */
export function truncate(value: string, max = MAX_STRING): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

// An ORM's query error (`Failed query: <sql>\nparams: <values>`) carries the bound values on a `params:` line.
const BOUND_VALUES = /\r?\nparams:[\s\S]*?(?=\n\s+at |$)/

/** `text` without an ORM's `params:` line, so no bound value leaves through an exception message or stack. */
export function withoutBoundValues(text: string): string {
  return text.replace(BOUND_VALUES, '')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function primitiveArray(value: unknown[]): AttributeValue | undefined {
  if (value.length === 0) return undefined
  if (value.every((v) => typeof v === 'string')) return (value as string[]).map((v) => truncate(v))
  if (value.every((v) => typeof v === 'number' && Number.isFinite(v))) return value as number[]
  if (value.every((v) => typeof v === 'boolean')) return value as boolean[]
  return undefined
}

function json(value: unknown): string {
  try {
    return truncate(JSON.stringify(value) ?? String(value))
  } catch {
    return '[unserialisable]'
  }
}

/** An `Error` (or a serialised `{ type, message, stack }`) as `exception.type`, `.message` and `.stacktrace`. */
export function exceptionAttributes(error: unknown): Attributes {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return {
      'exception.type': typeof code === 'string' ? code : error.name,
      'exception.message': truncate(withoutBoundValues(error.message)),
      'exception.stacktrace': error.stack ? truncate(withoutBoundValues(error.stack)) : undefined,
    }
  }
  if (isPlainObject(error) && (typeof error.message === 'string' || typeof error.type === 'string')) {
    // pino's browser serialiser says `msg`, its Node one `message`
    const message = typeof error.message === 'string' ? error.message : error.msg
    return {
      'exception.type': typeof error.type === 'string' ? error.type : 'Error',
      'exception.message': typeof message === 'string' ? truncate(withoutBoundValues(message)) : undefined,
      'exception.stacktrace': typeof error.stack === 'string' ? truncate(withoutBoundValues(error.stack)) : undefined,
    }
  }
  return { 'exception.type': 'Error', 'exception.message': truncate(withoutBoundValues(String(error))) }
}

/** The one-line message an error gives a span status (500 characters at most). */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return truncate(withoutBoundValues(error.message), 500)
  if (isPlainObject(error)) {
    const message = error.message ?? error.msg
    if (typeof message === 'string') return truncate(withoutBoundValues(message), 500)
  }
  return truncate(withoutBoundValues(String(error)), 500)
}

/**
 * Flatten `value` under `prefix` into `out`: `{ req: { method: 'GET' } }` → `req.method`. Top-level keys named
 * `err` or `error` holding an error become `exception.*` instead.
 */
export function flattenInto(out: Attributes, prefix: string, value: unknown, depth = 0): void {
  if (value === undefined || value === null) return
  if (typeof value === 'string') {
    out[prefix] = truncate(value)
    return
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out[prefix] = value
    return
  }
  if (typeof value === 'boolean') {
    out[prefix] = value
    return
  }
  if (typeof value === 'bigint') {
    out[prefix] = value.toString()
    return
  }
  if (value instanceof Date) {
    out[prefix] = value.toISOString()
    return
  }
  if (value instanceof Error) {
    Object.assign(out, exceptionAttributes(value))
    return
  }
  if (Array.isArray(value)) {
    const arr = primitiveArray(value)
    if (arr !== undefined) out[prefix] = arr
    else if (value.length > 0) out[prefix] = json(value)
    return
  }
  if (isPlainObject(value)) {
    if (depth >= MAX_DEPTH) {
      out[prefix] = json(value)
      return
    }
    for (const [key, inner] of Object.entries(value)) {
      if ((key === 'err' || key === 'error') && !prefix && (inner instanceof Error || isPlainObject(inner))) {
        Object.assign(out, exceptionAttributes(inner))
        continue
      }
      flattenInto(out, prefix ? `${prefix}.${key}` : key, inner, depth + 1)
    }
    return
  }
  if (typeof value !== 'function' && typeof value !== 'symbol') out[prefix] = json(value)
}

/** A plain object of fields as flat attributes (see `flattenInto`). */
export function flatten(fields: Record<string, unknown> | undefined): Attributes {
  const out: Attributes = {}
  if (fields) flattenInto(out, '', fields)
  return out
}
