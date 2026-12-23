// Stack traces to frames: V8 and browser JavaScript, Python, Java. The text is untrusted and may be cut anywhere:
// it is read line by line with anchored patterns over capped lines, and what doesn't parse is skipped.

export type StackLang = 'js' | 'python' | 'java'

export type Frame = {
  /** without `async`, a generic receiver (`Object.`) or a bundler's suffix; '' when anonymous */
  fn: string
  /** relative to the source root as far as that can be told (`normalizePath`); '' when unknown */
  file: string
  /** the app's own code, not a dependency or the runtime */
  app: boolean
}

export type Stack = { lang: StackLang | undefined; /** innermost first, in every language */ frames: Frame[] }

/** Characters of a stack that are read. */
export const STACK_READ_MAX = 32_768
const LINE_MAX = 2_000
const FRAMES_MAX = 200
const FN_MAX = 200
const FILE_MAX = 300

const NO_STACK: Stack = { lang: undefined, frames: [] }

// --- paths ---

// where deploys commonly put an app; the part after it is stable
const DEPLOY_DIR =
  /^\/(?:usr\/src\/app|var\/task|github\/workspace|vercel\/path\d+|(?:home|Users|var\/www)\/[^/]+(?:\/[^/]+)?|(?:srv|opt|root|usr\/src|(?:private\/)?tmp)(?:\/[^/]+)?|app|code|workspace|workdir|repo|bundle)\//
// a source root: what precedes it depends on the machine. A leading run of ROOTS says nothing, a MONOREPO dir does
const ROOTS = new Set(['src', 'dist', 'build', 'out', 'app'])
const MONOREPO = new Set(['packages', 'apps', 'services'])
// the next directory names one deploy
const PER_DEPLOY = new Set(['releases', 'deployments', 'versions', 'tmp'])
// a build id, commit or timestamp as a directory
const VOLATILE_DIR = /^(?:\d{6,}|v?\d+\.\d+\.\d+[\w.-]*|(?=[a-f-]*\d)[0-9a-f-]{7,64})$/i

const mixed = (s: string) => /[a-z]/.test(s) && /[A-Z]/.test(s)

/** A bundle's file name without its content hash: `index-BxK3f9a1.js` → `index.js`, `4821.3f2a1b9c.js` → `*.js`. */
function withoutHash(name: string): string {
  const ext = /\.(?:[cm]?js|css)$/.exec(name)?.[0]
  if (!ext) return name
  let stem = name.slice(0, -ext.length).replace(/\.(?:chunk|min|bundle)$/, '')
  // 8 base64url characters may hold a - or _ themselves, so they are read from the end
  const tail = /[-.]([\w-]{8})$/.exec(stem)?.[1]
  const token = /[-._]([0-9a-zA-Z]{8,64})$/.exec(stem)?.[1]
  if (tail && (/[-_]/.test(tail) ? mixed(tail) : /\d/.test(tail) || mixed(tail) || /^[A-Z]+$/.test(tail))) stem = stem.slice(0, -9)
  else if (token && /\d/.test(token)) stem = stem.slice(0, -token.length - 1)
  if (/^(?:\d+|(?=[a-f]*\d)[0-9a-f]{8,64})$/.test(stem)) stem = '*'
  return stem + ext
}

/** The path without what changes between deploys: origin, query, deploy directory, release id, content hash. */
export function normalizePath(raw: string): string {
  let p = raw.slice(0, LINE_MAX).replace(/\\/g, '/')
  const q = p.search(/[?#]/)
  if (q >= 0) p = p.slice(0, q)
  const url = /^([a-z][a-z0-9+.-]{1,30}):\/\/[^/]*/i.exec(p)
  if (url) p = p.slice(url[0].length)
  if (url && /^webpack/i.test(url[1])) p = p.replace(/^\/\([^()/]*\)\//, '/')
  p = p.replace(/^[a-z]:\//i, '/')
  const known = DEPLOY_DIR.exec(p)
  const absolute = !known && p.startsWith('/') && (!url || url[1].toLowerCase() === 'file')
  if (known) p = p.slice(known[0].length)
  const parts = p.split('/').filter((s) => s && s !== '.' && s !== '..')
  const name = withoutHash(parts.pop() ?? '')
  let dirs = parts
  const anchorOf = () => dirs.findIndex((d) => ROOTS.has(d) || MONOREPO.has(d))
  const per = dirs.findIndex((d) => PER_DEPLOY.has(d))
  let anchor = anchorOf()
  if (per >= 0 && (anchor < 0 || per < anchor)) dirs = dirs.slice(per + 2)
  dirs = dirs.filter((d) => !VOLATILE_DIR.test(d))
  anchor = anchorOf()
  if (anchor >= 0) {
    dirs = dirs.slice(anchor)
    while (ROOTS.has(dirs[0])) dirs = dirs.slice(1)
  } else if (absolute) dirs = dirs.slice(1).slice(-1) // an unknown root: its first directory may name the deploy
  return [...dirs.slice(-6), name].join('/').slice(-FILE_MAX)
}

// --- JavaScript ---

const JS_RUNTIME = /^(?:node|bun|deno|ext|cloudflare|cloudflare-internal|workerd|internal|native|jsr|[a-z-]*extension):|^internal\/|^\[?native|^</i
// Node's own files before the node: prefix
const JS_OLD_NODE = /^(?:events|net|timers|module|domain|_\w+)\.js$/
const JS_DEPENDENCY = /(?:^|\/)(?:node_modules|bower_components|vendor|\.yarn|\.pnpm|@vite|@id|webpack\/(?:runtime|bootstrap))(?:\/|$)|^https?:\/\/(?:deno\.land|jsr\.io|esm\.sh)\//
const JS_VENDOR_CHUNK = /^(?:chunk-)?vendors?(?:[-~.]|$)/

function jsFrame(rawFn: string, rawFile: string, evaluated = false): Frame {
  const file = normalizePath(rawFile)
  let fn = rawFn
    .trim()
    .replace(/^async /, '')
    .replace(/ \[as [^\]]*\]$/, '')
    .replace(/^(?:Object|Module|Function|Array|Promise|global|globalThis|exports)\.(?=.)/, '')
    .replace(/^(?:new )?<anonymous>$|\.<anonymous>$/, '')
    .replace(/(?:\/<)+$/, '')
  if (fn === '(anonymous)' || fn === 'anonymous' || fn === '?') fn = ''
  // bundlers number clashing names (`fetch2`, `run$1`), and the number moves between builds
  if (/\.[cm]?js$/.test(file)) fn = fn.replace(/(?<=[^\d$])\$?\d+$/, '')
  const name = file.slice(file.lastIndexOf('/') + 1)
  const slashed = rawFile.replace(/\\/g, '/')
  const app = !evaluated && /[\w*]/.test(file) && !JS_RUNTIME.test(rawFile) && !JS_OLD_NODE.test(rawFile) && !JS_DEPENDENCY.test(slashed) && !JS_VENDOR_CHUNK.test(name)
  return { fn: fn.slice(0, FN_MAX), file, app }
}

const LINE_COL = /:\d{1,9}:\d{1,9}$/
const NO_LOCATION = /^(?:<anonymous>|native|index \d{1,9}|unknown location)$/

/** `at fn (file:1:2)`, `at file:1:2`; the name ends at the first ` (`, the location at the last `)`. */
function v8Line(line: string): Frame | undefined {
  if (!line.startsWith('at ')) return
  const rest = line.slice(3).replace(/ \{$/, '').trim() // `{` opens the properties an inspector prints after it
  const open = rest.indexOf(' (')
  if (open > 0 && rest.endsWith(')')) {
    const loc = rest.slice(open + 2, -1).replace(/^address at /, '')
    const evaluated = loc.startsWith('eval at ')
    if (!LINE_COL.test(loc) && !NO_LOCATION.test(loc)) return
    return jsFrame(rest.slice(0, open), evaluated ? '<eval>' : loc.replace(LINE_COL, ''), evaluated)
  }
  if (rest === '<anonymous>') return jsFrame('', rest)
  const file = rest.replace(/^async /, '')
  // a time in a message (`at 10:30:15`) is no location
  if (LINE_COL.test(file) && /[a-z]/i.test(file)) return jsFrame('', file.replace(LINE_COL, ''))
}

/** `fn@https://host/file.js:1:2`; a URL may hold an @ itself (scoped packages), so the first one splits. */
function browserLine(line: string): Frame | undefined {
  const at = line.indexOf('@')
  if (at < 0) return
  const loc = line.slice(at + 1)
  const fn = line.slice(0, at).replace(/^[^*]{0,40}\*/, '')
  if (loc === '[native code]') return jsFrame(fn, loc)
  if (!/^(?:[a-z][a-z0-9+.-]{1,30}:\/\/|\/)/i.test(loc) || !LINE_COL.test(loc)) return
  const evaluated = / line \d+ > /.test(loc)
  return jsFrame(fn, evaluated ? '<eval>' : loc.replace(LINE_COL, ''), evaluated)
}

// --- Java ---

const JAVA_LINE = /^at ([^\s()]+)\(([^()]*)\)/
const JAVA_LOCATION = /^(?:[\w$-]+\.\w+(?::\d+)?|SourceFile(?::\d+)?|Native Method|Unknown Source|<\w+>)$/
const JAVA_DEPENDENCY =
  /^(?:javax?|jakarta|jdk|sun|com\.sun|kotlinx?|scala|groovy|clojure|android|androidx|dalvik|reactor|org\.(?:springframework|apache|hibernate|eclipse|junit|jboss|slf4j|codehaus|aspectj|postgresql|gradle)|io\.(?:netty|micrometer|opentelemetry|grpc|vertx|reactivex|quarkus|micronaut)|com\.(?:fasterxml|mysql|zaxxer|google\.common|google\.inject)|okhttp3|okio|ch\.qos)\./
// proxies and lambda classes, named afresh on each start
const JAVA_GENERATED = /\$\$(?:Lambda|Enhancer|FastClass|SpringCGLIB)|\$Proxy\d|Generated\w*Accessor/

function javaLine(line: string): Frame | undefined {
  const m = JAVA_LINE.exec(line)
  if (!m || !JAVA_LOCATION.test(m[2])) return
  const generated = JAVA_GENERATED.test(m[1])
  // `java.base/java.lang.Thread.run`, `app//com.acme.Order.total`: the module goes
  const parts = (generated ? m[1] : m[1].slice(m[1].lastIndexOf('/') + 1)).split('.')
  if (parts.length < 2) return
  // anonymous classes and lambdas are numbered in source order: `Order$1`, `lambda$total$0`
  const method = parts.pop()!.replace(/\$\d+$/, '')
  const cls = parts.pop()!.replace(/\$\d+(?=\$|$)/g, '')
  const pkg = parts.join('.')
  const source = /^[\w$-]+\.\w+/.exec(m[2])?.[0] ?? cls.split('$')[0]
  return {
    fn: `${cls}.${method}`.slice(0, FN_MAX),
    file: [...parts, source].join('/').slice(-FILE_MAX),
    app: !generated && !JAVA_DEPENDENCY.test(`${pkg}.`),
  }
}

// --- Python ---

const PY_HEADER = 'Traceback (most recent call last):'
// printed between the tracebacks of a chain
const PY_CHAIN = /^(?:The above exception was the direct cause of|During handling of the above exception, another exception occurred)/
const PY_DEPENDENCY = /(?:^|\/)(?:site-packages|dist-packages|lib(?:64)?\/(?:python|pypy)[\d.]*|python[\d.]*\/lib)\/|^</i
/** The gutter of an exception group (`  | `, `  + `). */
const PY_GUTTER = /^ *[|+] ?/

function pythonLine(line: string): Frame | undefined {
  if (!line.startsWith('File "')) return
  const end = line.indexOf('", line ')
  if (end < 0) return
  const m = /^\d+(?:, in (.*))?$/.exec(line.slice(end + 8))
  if (!m) return
  const raw = line.slice(6, end)
  const fn = m[1] ?? ''
  return { fn: fn.slice(0, FN_MAX), file: raw.startsWith('<') ? raw.slice(0, FILE_MAX) : normalizePath(raw), app: !PY_DEPENDENCY.test(raw.replace(/\\/g, '/')) }
}

function parsePython(text: string): Stack {
  let frames: Frame[] = []
  let header = false
  let ended = false
  for (const raw of text.split('\n')) {
    const line = raw.slice(0, LINE_MAX).trimEnd().replace(PY_GUTTER, '')
    if (PY_CHAIN.test(line)) {
      frames = []
      header = ended = false
      continue
    }
    if (ended || !line) continue
    if (line.endsWith(PY_HEADER) && !frames.length) {
      header = true
      continue
    }
    const f = raw.length <= LINE_MAX ? pythonLine(line.trim()) : undefined
    if (f) frames.push(f)
    else if (frames.length && !/^\s/.test(line)) ended = true // the exception line
  }
  // A whole traceback ends with its exception. Cut before that, the innermost frames are the missing ones, and what
  // is left (the entry point) would put unrelated errors together.
  if (header && !ended) frames = []
  return { lang: 'python', frames: frames.slice(-FRAMES_MAX).reverse() }
}

// --- all ---

const CAUSE = /^(?:Caused by:|Suppressed:|\{?\s*\[cause\]:)/

/**
 * Frames of a stack, innermost first. Chained exceptions give the frames of the outermost one only, in every language:
 * it is the one `exception.type` names. In Java it is printed first (up to `Caused by:`), in Python last.
 */
export function parseStack(text: string): Stack {
  if (typeof text !== 'string' || !text) return NO_STACK
  const head = text.slice(0, STACK_READ_MAX)
  const pythonFirst = /^\s*(?:[|+] ?)?(?:(?:Exception Group )?Traceback \(most recent call last\):|File ")/.test(head)
  if (!pythonFirst) {
    const js: Frame[] = []
    const java: Frame[] = []
    for (const raw of head.split('\n')) {
      if (raw.length > LINE_MAX) continue
      const line = raw.trim()
      if ((js.length || java.length) && CAUSE.test(line)) break
      const j = javaLine(line)
      if (j) java.push(j)
      else {
        const f = v8Line(line) ?? browserLine(line)
        if (f) js.push(f)
      }
      if (js.length + java.length >= FRAMES_MAX) break
    }
    if (js.length || java.length) return js.length >= java.length ? { lang: 'js', frames: js } : { lang: 'java', frames: java }
  }
  // the innermost frames are at the end, so a long one is read from there
  const python = parsePython(text.length > STACK_READ_MAX ? text.slice(-STACK_READ_MAX) : text)
  return pythonFirst || python.frames.length ? python : NO_STACK
}

/** Text without the stack trace printed in it: what is left is the message around it. */
export function withoutStack(text: string): string {
  if (!text.includes('\n')) return text
  const python = text.includes(PY_HEADER)
  return text
    .split('\n')
    .filter((raw) => {
      if (raw.length > LINE_MAX) return true
      const line = raw.trim()
      if (python && (/^\s/.test(raw) || line.endsWith(PY_HEADER))) return false
      return !(javaLine(line) || v8Line(line) || browserLine(line) || pythonLine(line) || /^\.\.\. \d+ (?:more|common frames omitted)$/.test(line))
    })
    .join('\n')
}
