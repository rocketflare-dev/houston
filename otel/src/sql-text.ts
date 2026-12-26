// Reading SQL text cheaply, without a parser: one pass of a small tokenizer that knows strings (`'…'`, `E'…'`,
// `$tag$…$tag$`), quoted identifiers, comments, numbers and `$n` placeholders. `redactSql` drops every literal,
// `summarizeSql` says what a statement is, `redactErrorMessage` drops the values a database error quotes.

/** What a statement is: an ordinary one, transaction control (`BEGIN`, `COMMIT`, …), or a setting (`SET`, `set_config`). */
export type SqlSummary =
  | { kind: 'statement'; operation?: string; collection?: string }
  | { kind: 'transaction' }
  | { kind: 'setting'; name?: string }

type TokenType = 'word' | 'ident' | 'string' | 'number' | 'param' | 'punct'

interface Token {
  type: TokenType
  /** Words and identifiers: the name (unquoted); strings: the body; others: the raw text. */
  value: string
}

/** Past this many characters nothing more is read: the text is capped long before it. */
const SCAN_LIMIT = 65_536

const isSpace = (c: string) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f'
const isDigit = (c: string) => c >= '0' && c <= '9'
const isWordStart = (c: string) =>
  (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c > '\u007f'
const isWordPart = (c: string) => isWordStart(c) || isDigit(c) || c === '$'

/** Where a quoted run that opened at `start` (on `quote`) ends, one past the closing quote. */
function quotedEnd(text: string, start: number, quote: string, backslash: boolean): number {
  let i = start + 1
  while (i < text.length) {
    const c = text[i]
    if (backslash && c === '\\') {
      i += 2
      continue
    }
    if (c === quote) {
      if (text[i + 1] === quote) {
        i += 2
        continue
      }
      return i + 1
    }
    i++
  }
  return text.length
}

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y

/**
 * Walk `text`, calling `onToken` for every token and `onSpace` between tokens that had
 * whitespace or a comment between them. `onToken` returning false stops the walk. `mysql`
 * reads its strings: a backslash escapes, and double quotes hold one too.
 */
function scan(
  text: string,
  onToken: (token: Token, raw: string) => boolean,
  onSpace: () => void,
  mysql = false
): void {
  const end = Math.min(text.length, SCAN_LIMIT)
  let i = 0
  let spaced = false
  const emit = (type: TokenType, value: string, from: number, to: number) => {
    if (spaced) onSpace()
    spaced = false
    return onToken({ type, value }, text.slice(from, to))
  }
  while (i < end) {
    const c = text[i]
    if (isSpace(c)) {
      spaced = true
      i++
      continue
    }
    if (c === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? text.length : nl + 1
      spaced = true
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2)
      i = close === -1 ? text.length : close + 2
      spaced = true
      continue
    }
    if (c === "'" || (mysql && c === '"')) {
      const to = quotedEnd(text, i, c, mysql)
      if (!emit('string', text.slice(i + 1, to - 1), i, to)) return
      i = to
      continue
    }
    if (c === '"') {
      const to = quotedEnd(text, i, '"', false)
      if (!emit('ident', text.slice(i + 1, to - 1).replaceAll('""', '"'), i, to)) return
      i = to
      continue
    }
    if (c === '$') {
      if (isDigit(text[i + 1] ?? '')) {
        let to = i + 1
        while (to < text.length && isDigit(text[to])) to++
        if (!emit('param', text.slice(i, to), i, to)) return
        i = to
        continue
      }
      DOLLAR_TAG.lastIndex = i
      const tag = DOLLAR_TAG.exec(text)?.[0]
      if (tag) {
        const close = text.indexOf(tag, i + tag.length)
        const to = close === -1 ? text.length : close + tag.length
        if (!emit('string', text.slice(i + tag.length, close === -1 ? to : close), i, to)) return
        i = to
        continue
      }
    }
    if (isDigit(c) || (c === '.' && isDigit(text[i + 1] ?? ''))) {
      let to = i
      while (to < text.length && (isDigit(text[to]) || text[to] === '.')) to++
      if ((text[to] === 'e' || text[to] === 'E') && /[-+\d]/.test(text[to + 1] ?? '')) {
        to += 2
        while (to < text.length && isDigit(text[to])) to++
      }
      if (!emit('number', text.slice(i, to), i, to)) return
      i = to
      continue
    }
    if (isWordStart(c)) {
      let to = i + 1
      while (to < text.length && isWordPart(text[to])) to++
      const word = text.slice(i, to)
      // A prefixed string: E'…' (backslash escapes), B'…', X'…', N'…', U&'…'.
      if (text[to] === "'" && /^(?:[EeBbXxNn])$/.test(word)) {
        const close = quotedEnd(text, to, "'", word === 'E' || word === 'e')
        if (!emit('string', text.slice(to + 1, close - 1), i, close)) return
        i = close
        continue
      }
      if (!emit('word', word, i, to)) return
      i = to
      continue
    }
    if (!emit('punct', c, i, i + 1)) return
    i++
  }
}

/**
 * `text` with every literal replaced by `?` and comments dropped, at most `max` characters
 * (an ellipsis marks a cut). Placeholders (`$1`), identifiers, keywords and operators stay.
 * `mysql`: the text is MySQL's, where `"…"` is a string and a backslash escapes a quote.
 */
export function redactSql(text: string, max = Number.POSITIVE_INFINITY, mysql = false): string {
  let out = ''
  let full = false
  scan(
    text,
    (token, raw) => {
      out += token.type === 'string' || token.type === 'number' ? '?' : raw
      if (out.length > max) full = true
      return !full
    },
    () => {
      if (out.length > 0) out += ' '
    },
    mysql
  )
  return full ? `${out.slice(0, Math.max(0, max - 1))}…` : out
}

const TRANSACTION_CONTROL = new Set([
  'BEGIN',
  'START',
  'COMMIT',
  'END',
  'ROLLBACK',
  'ABORT',
  'SAVEPOINT',
  'RELEASE',
])
const MAIN_OPERATIONS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'])

/** Which keyword introduces the target table of each operation. */
const TARGET_AFTER: Record<string, string | undefined> = {
  SELECT: 'FROM',
  DELETE: 'FROM',
  INSERT: 'INTO',
  MERGE: 'INTO',
}

/** The operation, the first table it names, or what kind of non-statement it is. */
export function summarizeSql(text: string): SqlSummary {
  let first: string | undefined
  let operation: string | undefined
  let depth = 0
  let wantTarget = false
  let name: string[] | undefined
  let dotted = false
  let setting: 'set' | 'set_config' | 'set_config_open' | undefined
  let result: SqlSummary | undefined

  scan(
    text,
    token => {
      const upper = token.type === 'word' ? token.value.toUpperCase() : ''
      if (first === undefined) {
        if (token.type !== 'word') {
          result = { kind: 'statement' }
          return false
        }
        first = upper
        if (TRANSACTION_CONTROL.has(first)) {
          result = { kind: 'transaction' }
          return false
        }
        if (first === 'SET' || first === 'RESET') setting = 'set'
        else if (first !== 'WITH') {
          operation = first
          wantTarget = first === 'UPDATE' || first === 'TRUNCATE'
        }
        return true
      }

      if (setting === 'set') {
        // SET [LOCAL | SESSION] name …; RESET name
        const part = token.type === 'word' || token.type === 'ident'
        if (!name && (upper === 'LOCAL' || upper === 'SESSION')) return true
        if (part && (!name || dotted)) {
          name = [...(name ?? []), token.value]
          dotted = false
          return true
        }
        if (name && !dotted && token.value === '.') {
          dotted = true
          return true
        }
        result = { kind: 'setting', name: name?.join('.') }
        return false
      }
      if (setting === 'set_config') {
        setting = token.value === '(' ? 'set_config_open' : undefined
        if (setting) return true
      }
      if (setting === 'set_config_open') {
        result = { kind: 'setting', name: token.type === 'string' ? token.value : undefined }
        return false
      }
      if (operation === 'SELECT' && name === undefined && !wantTarget && upper === 'SET_CONFIG') {
        setting = 'set_config'
        return true
      }

      if (name !== undefined) {
        // Reading a dotted name: `"public"."orders"`, `orders`.
        if (dotted && (token.type === 'word' || token.type === 'ident')) {
          name.push(token.value)
          dotted = false
          return true
        }
        if (!dotted && token.value === '.') {
          dotted = true
          return true
        }
        return false
      }
      if (token.value === '(') depth++
      else if (token.value === ')') depth = Math.max(0, depth - 1)
      if (depth > 0) return true

      if (operation === undefined) {
        // After WITH: the statement's own operation is the first one at depth 0.
        if (MAIN_OPERATIONS.has(upper)) {
          operation = upper
          wantTarget = upper === 'UPDATE'
        }
        return true
      }
      if (wantTarget) {
        if (upper === 'ONLY' || upper === 'TABLE') return true
        if (token.type === 'word' || token.type === 'ident') {
          name = [token.value]
          return true
        }
        return false
      }
      const after = TARGET_AFTER[operation]
      if (!after) return false
      if (upper === after) wantTarget = true
      return true
    },
    () => {}
  )

  if (result) return result
  if (setting) return { kind: 'setting', name: name?.join('.') }
  return {
    kind: 'statement',
    operation,
    ...(name && name.length > 0 && { collection: name.join('.') }),
  }
}

/**
 * A database error's message with the values it may quote removed: every single-quoted run, a
 * double-quoted run after a colon (`invalid input syntax for type uuid: "…"`), and anything from
 * a `params:` line on (an ORM's wrapper may append the bound values). Identifiers in double
 * quotes elsewhere (`relation "orders" does not exist`) stay.
 */
export function redactErrorMessage(message: string, max = 500): string {
  let out = message.split(/\r?\n\s*params:/)[0]
  out = out.split(/\r?\n/)[0]
  out = out.replace(/'(?:[^']|'')*'/g, '?')
  out = out.replace(/:\s*"(?:[^"]|"")*"/g, ': ?')
  return out.length > max ? `${out.slice(0, max - 1)}…` : out
}
