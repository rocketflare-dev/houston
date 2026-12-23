// What makes two errors the same issue: the fingerprint, its readable title and culprit, and the issue's id. Pure and
// deterministic, so ingest and the browser agree on the id without asking each other.
import { parseStack, withoutStack, type Frame, type Stack } from './stack.ts'

/** Bump on any change that gives an existing error another fingerprint. */
export const FINGERPRINT_VERSION = 1

const TOP_FRAMES = 5
const READ_MAX = 4_096
const MESSAGE_MAX = 500
export const TITLE_MAX = 200
const TYPE_MAX = 200

export type Fingerprint = {
  /** readable and unambiguous (JSON); hashed into the id */
  fingerprint: string
  /** from the normalised message: safe to send in an alert */
  title: string
  /** the innermost app frame, `fn (file)` */
  culprit?: string
}

/** `s` cut to `max` characters, never between the halves of a surrogate pair. */
export function cut(s: string, max: number): string {
  if (s.length <= max) return s
  const c = s.charCodeAt(max - 1)
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max)
}

/**
 * A message with its variable parts as placeholders: `<url>`, `<email>`, `<str>` (quoted), `<time>`, `<id>`, `<n>`.
 * A stack printed in it goes, and so do an ORM's bound values (a `params:` line). An unclosed quote runs to the end.
 */
export function normalizeMessage(raw: string): string {
  let s = withoutStack(raw.slice(0, 32_768))
  const params = s.search(/\r?\nparams:/)
  if (params >= 0) s = s.slice(0, params)
  s = s
    .slice(0, READ_MAX)
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'`<>)\]}]+/gi, '<url>')
    .replace(/[\w.+%-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/g, '<email>')
    .replace(/"(?:[^"\\]|\\[\s\S]?)*(?:"|$)/g, '<str>')
    .replace(/`(?:[^`\\]|\\[\s\S]?)*(?:`|$)/g, '<str>')
    .replace(/“[^”]*(?:”|$)/g, '<str>')
    // an apostrophe (can't, users' data) opens nothing, and one inside a word closes nothing
    .replace(/(?<!\w)'(?:[^'\\]|\\[\s\S]?|'(?=\w))*(?:'|$)/g, '<str>')
    .replace(/\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?/g, '<time>')
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<id>')
    .replace(/\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{8,}\b/gi, '<id>') // hex
    .replace(/\b(?=[A-Za-z_-]*\d)(?=[\d_-]*[A-Za-z])[\w-]{16,}/g, (t) => (/^[A-Z]+[A-Z0-9]*_[A-Z0-9_]+$/.test(t) ? t : '<id>')) // opaque tokens, not ERR_HTTP2_…
    .replace(/\b[a-z]{2,12}_(?=[A-Za-z]*\d)[A-Za-z0-9]+\b/g, '<id>') // prefixed: ord_8fk2
    .replace(/(?<=[a-z])\d{3,}\b/g, '<n>') // user123, but not a code (E1001, P2002)
    // a 4xx or 5xx named as a status stays: a 404 and a 500 are different problems
    .replace(/(?<!\w)(?<!\b(?:status(?: code)?|http(?:\/[\d.]{1,3})?|returned|responded(?: with)?|failed(?: with)?)\W{1,3}(?=[45]\d\d\b))[-+]?\d+(?:[.,:]\d+)*(?:e[-+]?\d+)?/gi, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
  return cut(s, MESSAGE_MAX)
}

// some ids are all digits by chance, so a number and an id count as the same
const messageKey = (normalised: string) => normalised.replaceAll('<id>', '<n>')

/** The class without its module: a logger and a tracer in one process may name the same class either way. */
function shortType(type: string): string {
  const t = cut(type.trim(), TYPE_MAX) || 'Error'
  if (/\s/.test(t)) return normalizeMessage(t) || 'Error' // no class name: free text
  return /[.:]([\w$]+)$/.exec(t)?.[1] ?? t
}

// --- frames ---

// compiled JavaScript: its names may be mangled. A .ts, .tsx, .vue… path is a source file
const isCompiled = (f: Frame) => /\.[cm]?js$/.test(f.file) || !/\.\w+$/.test(f.file)
/** 1 or 2 characters, or 3 of mixed kind (`uPe`, `t$1`), but not `run` or `GET`. */
const mangled = (id: string) => id.length <= 2 || (id.length === 3 && !/^(?:[A-Za-z][a-z]{2}|[A-Z]{3})$/.test(id))

function isMinified(f: Frame, lang: Stack['lang']): boolean {
  if (!f.fn) return false
  const names = f.fn.replace(/^new /, '').split(/[./]/)
  if (lang === 'js') return isCompiled(f) && names.some(mangled)
  return lang === 'java' && names.every((n) => n.length <= 2)
}

/**
 * The top app frames, each once (recursion depth and repeated middleware don't count), or none when they can't tell
 * two errors apart: mostly minified names, or a nameless function at the top of a stack that is all one bundle.
 */
function usableFrames(stack: Stack): Frame[] {
  const seen = new Set<string>()
  const top: Frame[] = []
  let minified = 0
  for (const f of stack.frames) {
    if (!f.app) continue
    const min = isMinified(f, stack.lang)
    const frame = min ? { ...f, fn: '' } : f
    const key = JSON.stringify([f.fn, f.file])
    if (seen.has(key)) continue
    seen.add(key)
    top.push(frame)
    if (min) minified++
    if (top.length === TOP_FRAMES) break
  }
  if (!top.length || minified * 2 >= top.length) return []
  if (stack.lang === 'js' && !top[0].fn && isCompiled(top[0]) && top.every((f) => f.file === top[0].file)) return []
  return top
}

function culpritOf(stack: Stack): string | undefined {
  const f = stack.frames.find((x) => x.app)
  if (!f) return undefined
  return f.fn && !isMinified(f, stack.lang) ? `${f.fn} (${f.file})` : f.file
}

// --- fingerprints ---

/** An exception: its type and top app frames, else its type and normalised message. */
export function exceptionFingerprint(e: { type?: string; message?: string; stack?: string }): Fingerprint {
  const type = shortType(e.type ?? '')
  const message = normalizeMessage(e.message ?? '')
  const stack = parseStack(e.stack ?? '')
  const frames = usableFrames(stack)
  const culprit = culpritOf(stack)
  return {
    fingerprint: JSON.stringify(frames.length ? ['frames', type, frames.map((f) => [f.fn, f.file])] : ['message', type, messageKey(message)]),
    title: cut(message ? `${type}: ${message}` : type, TITLE_MAX),
    ...(culprit && { culprit }),
  }
}

/** The part of a log body that says what happened: a structured body's message, else its keys. */
function logText(body: string): string {
  if (!/^\s*\{/.test(body)) return body
  let o: Record<string, unknown>
  try {
    o = JSON.parse(body) as Record<string, unknown>
  } catch {
    return body
  }
  const nested = (o.error ?? o.err) as { message?: unknown } | string | null | undefined
  for (const v of [o.message, o.msg, nested && typeof nested === 'object' ? nested.message : nested, o.event]) if (typeof v === 'string' && v.trim()) return v
  return `{${Object.keys(o).slice(0, 20).join(', ')}}`
}

/** A log without an exception: its normalised message. */
export function logFingerprint(body: string): Fingerprint {
  const message = normalizeMessage(logText(body))
  return { fingerprint: JSON.stringify(['log', messageKey(message)]), title: cut(message, TITLE_MAX) || 'Error' }
}

export type IssueIdentity = { projectId: string; service: string; env?: string | null; fingerprint: string }

/** The issue's id: 128 bits of SHA-256, as 32 hex characters, over the identity as a JSON array (no ambiguous joins). */
export async function issueId({ projectId, service, env, fingerprint }: IssueIdentity): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([projectId, service, env || null, fingerprint]))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('')
}
