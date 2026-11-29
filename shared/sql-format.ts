// A small SQL layout for the span drawer: tokens typed for highlighting, a line break before each major clause at the
// top level and before AND / OR in its conditions. Not a parser: unknown text passes through unchanged.

export type SqlTokenKind = 'keyword' | 'ident' | 'string' | 'number' | 'param' | 'punct' | 'comment' | 'space'
export type SqlToken = { text: string; kind: SqlTokenKind }

const KEYWORDS = new Set(
  (
    'select from where and or not in is null like ilike between exists as on join left right full inner outer cross natural ' +
    'group order by having limit offset fetch first next rows only returning insert into values update set delete ' +
    'with recursive union intersect except all distinct case when then else end asc desc nulls conflict do nothing ' +
    'create table index drop alter add column primary key references default begin commit rollback for share using ' +
    'true false lateral filter over partition window cast any some'
  ).split(' '),
)

const TOKEN = new RegExp(
  [
    /(?<space>\s+)/.source,
    /(?<comment>--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))/.source,
    /(?<string>'(?:[^']|'')*'?|\$(?<tag>[A-Za-z_]*)\$[\s\S]*?(?:\$\k<tag>\$|$))/.source,
    /(?<quoted>"(?:[^"]|"")*"?|`[^`]*`?)/.source,
    /(?<param>\$\d+|\?|:[A-Za-z_]\w*|@[A-Za-z_]\w*)/.source,
    /(?<number>\d+(?:\.\d+)?(?:e[+-]?\d+)?)/.source,
    /(?<word>[A-Za-z_][\w$]*)/.source,
    /(?<punct>::|<=|>=|<>|!=|\|\||[\s\S])/.source,
  ].join('|'),
  'gy',
)

export function tokenizeSql(sql: string): SqlToken[] {
  const out: SqlToken[] = []
  TOKEN.lastIndex = 0
  for (let m = TOKEN.exec(sql); m && m[0]; m = TOKEN.exec(sql)) {
    const g = m.groups!
    const kind: SqlTokenKind = g.space ? 'space' : g.comment ? 'comment' : g.string ? 'string' : g.quoted ? 'ident' : g.param ? 'param' : g.number ? 'number' : g.word ? (KEYWORDS.has(g.word.toLowerCase()) ? 'keyword' : 'ident') : 'punct'
    out.push({ text: m[0], kind })
  }
  return out
}

const CLAUSE = new Set(['select', 'from', 'where', 'set', 'values', 'having', 'limit', 'offset', 'returning', 'union', 'intersect', 'except', 'join', 'update', 'delete', 'insert', 'with'])
const JOIN_MOD = new Set(['left', 'right', 'full', 'inner', 'cross', 'natural'])
const CONDITION = new Set(['where', 'on', 'having'])

/**
 * Tokens with runs of whitespace collapsed to one space, and a newline before each top-level clause (`select`,
 * `from`, `where`, `set`, `values`, joins, `group by`, `order by`, …) and, indented, before top-level `and` / `or`
 * in a `where`, `on` or `having`. Text inside parentheses stays on its line; comments keep their own line end.
 */
export function formatSql(sql: string): SqlToken[] {
  const toks = tokenizeSql(sql.trim())
  const words = toks.map((t) => (t.kind === 'keyword' ? t.text.toLowerCase() : ''))
  const nextWord = (i: number) => {
    for (let j = i + 1; j < toks.length; j++) if (toks[j].kind !== 'space' && toks[j].kind !== 'comment') return words[j]
    return ''
  }
  const prevWord = (i: number) => {
    for (let j = i - 1; j >= 0; j--) if (toks[j].kind !== 'space' && toks[j].kind !== 'comment') return words[j]
    return ''
  }
  const out: SqlToken[] = []
  let depth = 0
  let inCondition = false
  let between = false
  const breakLine = (indent: string) => {
    while (out.length && out[out.length - 1].kind === 'space') out.pop()
    if (out.length) out.push({ text: '\n' + indent, kind: 'space' })
  }
  toks.forEach((t, i) => {
    if (t.kind === 'space') {
      const last = out[out.length - 1]
      if (out.length && last.kind !== 'space') out.push({ text: last.kind === 'comment' && last.text.startsWith('--') ? '\n' : ' ', kind: 'space' })
      return
    }
    if (t.kind === 'punct' && t.text === '(') depth++
    if (t.kind === 'punct' && t.text === ')') depth = Math.max(0, depth - 1)
    const w = words[i]
    if (w === 'between') between = true
    if (depth === 0 && w) {
      const prev = prevWord(i)
      const next = nextWord(i)
      const starts =
        (CLAUSE.has(w) && !(w === 'join' && (JOIN_MOD.has(prev) || prev === 'outer')) && !(w === 'from' && prev === 'delete') && !(w === 'update' && (prev === 'do' || prev === 'for')) && !(w === 'select' && ['union', 'all', 'intersect', 'except'].includes(prev))) ||
        (JOIN_MOD.has(w) && (next === 'join' || next === 'outer')) ||
        ((w === 'group' || w === 'order') && next === 'by') ||
        (w === 'on' && next === 'conflict')
      if (starts) {
        breakLine('')
        inCondition = CONDITION.has(w)
      } else if (w === 'on') {
        breakLine('  ')
        inCondition = true
      } else if (inCondition && (w === 'and' || w === 'or') && !(w === 'and' && between)) {
        breakLine('  ')
      }
    }
    if (w === 'and') between = false
    out.push(t)
  })
  while (out.length && out[out.length - 1].kind === 'space') out.pop()
  return out
}

export const sqlText = (tokens: readonly SqlToken[]) => tokens.map((t) => t.text).join('')
