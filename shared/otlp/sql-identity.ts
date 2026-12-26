// What makes two SQL texts the same statement: literals and placeholders all read alike, and a list of them counts
// once however long it is. Pure; the hash of `normalized` and the storage are worker/lib/sql-texts.ts.
import { redactSql } from '../../otel/src/sql-text.ts'

/** Past this many characters nothing is read (redactSql's own limit). */
const READ_MAX = 65_536

export type SqlIdentity = {
  /** what is hashed; not for reading */
  normalized: string
  /** the statement without its literals, for people */
  text: string
}

/** `mysql`: the sender's dialect has `"…"` strings and backslash escapes. null when there is no statement in it. */
export function sqlIdentity(raw: string, mysql = false): SqlIdentity | null {
  const cut = raw.length > READ_MAX
  const text = redactSql(cut ? raw.slice(0, READ_MAX) : raw, undefined, mysql).trim()
  return text ? { text: cut ? `${text}…` : text, normalized: normalizeRedacted(text) } : null
}

// redacted text only: no strings or comments left. `?1` arrives as `??`, `:1` as `:?`
const TOKEN = /"[^"]*(?:""[^"]*)*"?|`[^`]*`?|::|\$\d+|\?+|:\?|[:@][A-Za-z_]\w*|%s\b|%\(\w+\)s\b|[\w$\u0080-\uffff]+|\S/g
const PLACEHOLDER = /^(?:\$\d|\?|:[^:]|@.|%.)/

/** Words that count as a value inside a list: a multi-row insert has `default` where a row leaves a column out. */
const VALUE_WORD = /^(?:default|null|true|false)$/i
/** What a parenthesised list of values follows. */
const LIST_WORD = /^(?:in|any|all|some)$/i
/** A sign after one of these (or after an operator) belongs to the literal, not to a subtraction. */
const BEFORE_SIGN = /^(?:[(,=<>[+*/%|-]|and|or|between|then|else|when|select|returning|in|by|limit|offset|set|where|not|like)$/i

/** Tokens of redacted SQL, one space apart, placeholders as `?`, and lists of values as one. */
export function normalizeRedacted(sql: string): string {
  const t: string[] = []
  for (const [m] of sql.matchAll(TOKEN)) {
    if (!PLACEHOLDER.test(m)) {
      t.push(m)
      continue
    }
    const sign = t[t.length - 1]
    if ((sign === '-' || sign === '+') && (t.length === 1 || BEFORE_SIGN.test(t[t.length - 2]))) t.pop() // -5 and 5 are both a literal
    t.push('?')
  }
  const out: string[] = []
  let i = 0
  while (i < t.length) {
    out.push(t[i++])
    const word = out[out.length - 1]
    if (/^values$/i.test(word) && t[i] === '(') i = rows(t, i, out)
    else if ((t[i] === '(' && LIST_WORD.test(word)) || (t[i] === '[' && /^array$/i.test(word))) {
      const end = valueList(t, i)
      if (end) {
        out.push(t[i], '?', t[i] === '(' ? ')' : ']')
        i = end
      }
    }
  }
  return out.join(' ')
}

/** Past the list that opens at `i` when it holds values only (or tuples of them), else 0. */
function valueList(t: string[], i: number): number {
  let depth = 1 // open lists; a value or a list is due after an opening or a comma
  let due = true
  for (let j = i + 1; j < t.length; j++) {
    const x = t[j]
    if (due && x === '(') depth++
    else if (due && (x === '?' || VALUE_WORD.test(x))) {
      due = false
      if (t[j + 1] === '::') j = castEnd(t, j + 1)
    } else if (!due && x === ',') due = true
    else if (!due && (x === ')' || x === ']')) {
      if (--depth === 0) return j + 1
    } else return 0
  }
  return 0
}

/** The last token of the cast at `i`: `::uuid`, `::varchar(10)`, `::"public"."status"[]`. */
function castEnd(t: string[], i: number): number {
  let depth = 0
  for (; i + 1 < t.length; i++) {
    const next = t[i + 1]
    if (next === '(' || next === '[') depth++
    else if (next === ')' || next === ']') {
      if (depth-- === 0) break
    } else if (next === ',' && depth === 0) break
  }
  return i
}

/** Writes each distinct row of a VALUES that starts at `i` once, and says where the rows end. */
function rows(t: string[], i: number, out: string[]): number {
  const seen = new Set<string>()
  for (;;) {
    let end = valueList(t, i)
    let row = '( ? )'
    if (!end) {
      end = i
      let depth = 0
      do {
        if (t[end] === '(') depth++
        else if (t[end] === ')') depth--
        end++
      } while (depth > 0 && end < t.length)
      row = t.slice(i, end).join(' ')
    }
    if (!seen.has(row)) {
      if (seen.size) out.push(',')
      seen.add(row)
      out.push(row)
    }
    if (t[end] !== ',' || t[end + 1] !== '(') return end
    i = end + 1
  }
}
