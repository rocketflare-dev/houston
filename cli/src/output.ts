// Human output: dense plain-text tables (no box drawing, so they grep and diff), colour only where it means something
// (severity, status, monitor state). Text from the server is made inert before it is printed. `--json` bypasses all of it.
import chalk from 'chalk'
import { formatDuration, formatTime, toMs } from '../../shared/format.ts'

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g
/** No escape sequences from the data: it can't move the cursor or retitle the terminal. */
export const inert = (s: string) => s.replace(/\r\n?/g, '\n').replace(CONTROL, '')

export function cell(v: unknown): string {
  if (v === null || v === undefined || v === '') return '-'
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
  return inert(s).replace(/[\t\n]+/g, ' ')
}

export type Column<R> = { header: string; value: (r: R) => unknown; style?: (text: string, r: R) => string; right?: boolean; max?: number }

const width = () => (process.stdout.isTTY ? process.stdout.columns || 120 : Infinity)
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + '…' : s)

/** Columns two spaces apart, header dim; the last column is cut to the terminal's width (on a TTY). */
export function table<R>(rows: readonly R[], cols: readonly Column<R>[], empty = '(nothing)'): string {
  if (!rows.length) return chalk.dim(empty)
  const cells = rows.map((r) => cols.map((c) => (c.max ? cut(cell(c.value(r)), c.max) : cell(c.value(r)))))
  const w = cols.map((c, i) => Math.max(c.header.length, ...cells.map((l) => l[i].length)))
  const used = w.slice(0, -1).reduce((a, b) => a + b + 2, 0)
  const last = Math.max(20, width() - used)
  const pad = (s: string, i: number) => (i === cols.length - 1 ? cut(s, last) : cols[i].right ? s.padStart(w[i]) : s.padEnd(w[i]))
  const head = chalk.dim(cols.map((c, i) => pad(c.header, i)).join('  ').trimEnd())
  const body = cells.map((l, ri) =>
    l
      .map((s, i) => {
        const p = pad(s, i)
        const st = cols[i].style
        return st ? st(p, rows[ri]) : p
      })
      .join('  ')
      .trimEnd(),
  )
  return [head, ...body].join('\n')
}

/** key: value lines, keys dim. */
export const fields = (pairs: [string, unknown][]) => {
  const w = Math.max(...pairs.map(([k]) => k.length))
  return pairs.map(([k, v]) => `${chalk.dim(k.padEnd(w))}  ${cell(v)}`).join('\n')
}

export function severityStyle(sev: unknown): (s: string) => string {
  const v = String(sev ?? '')
  if (v === 'ERROR' || v === 'FATAL') return chalk.red
  if (v === 'WARN') return chalk.yellow
  if (v === 'DEBUG' || v === 'TRACE') return chalk.dim
  return (s) => s
}
export const statusStyle = (st: unknown): ((s: string) => string) => (st === 'ERROR' ? chalk.red : (s) => s)
export const stateStyle = (st: unknown): ((s: string) => string) =>
  st === 'firing' || st === 'error' ? chalk.red : st === 'no_data' ? chalk.yellow : st === 'resolved' ? chalk.green : (s) => s

/** Row timestamps (RFC3339 or ms) as local `YYYY-MM-DD HH:mm:ss.SSS`. */
export const when = (v: unknown) => {
  const ms = toMs(v)
  return Number.isFinite(ms) ? formatTime(ms, { date: true }) : cell(v)
}
/** Epoch ms → `YYYY-MM-DD HH:mm` local, `-` for none. */
export const day = (ms: number | null | undefined) => (ms ? formatTime(ms, { date: true, millis: false }).slice(0, 16) : '-')
export const dur = (ns: unknown) => (ns == null ? '-' : formatDuration(Number(ns)))

export const json = (v: unknown) => JSON.stringify(v, null, 2)
