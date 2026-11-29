// tail: the live tail over GET /api/tail (WebSocket, protocol in worker/lib/tail/protocol.ts) with a Bearer token.
// Rows print as they arrive, oldest first; --json is NDJSON (one row per line). Reconnects with backoff; Ctrl-C,
// --for or --count ends it.
import chalk from 'chalk'
import type { Command } from 'commander'
import { durationMs, DURATION_RE } from '../../../shared/query/ast.ts'
import { backoffMs, fingerprint } from '../../../shared/tail.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { cell, dur, severityStyle, statusStyle, when } from '../output.ts'
import { fieldValue, signalOf, stateFrom, type QueryOpts } from './search.ts'
import { parseFieldList } from '../../../shared/query/cli-filters.ts'

type Row = Record<string, unknown>
type Frame =
  | { type: 'ready'; seq: number; replayed: number }
  | { type: 'rows'; seq: number; n: number; rows: Row[] }
  | { type: 'lagging'; on: boolean }
  | { type: 'dropped'; count: number; total: number }
  | { type: 'error'; error: string; message?: string; issues?: { path: string; message: string }[] }

const PING_MS = 25_000
/** Close code for a session (here: the token) that ended. */
const SESSION_ENDED = 4401

function line(signal: 'logs' | 'spans', r: Row, fieldList: string[]): string {
  if (fieldList.length) return fieldList.map((f) => cell(f === 'ts' ? when(r.ts) : fieldValue(signal, r, f))).join('  ')
  if (signal === 'logs') return `${chalk.dim(when(r.ts))}  ${severityStyle(r.severity)(cell(r.severity).padEnd(5))}  ${cell(r.service).padEnd(14)}  ${cell(r.body)}`
  return `${chalk.dim(when(r.ts))}  ${cell(r.service).padEnd(14)}  ${dur(r.duration_ns).padStart(9)}  ${statusStyle(r.status)(cell(r.status).padEnd(5))}  ${cell(r.name)}  ${chalk.dim(cell(r.trace_id))}`
}

async function tail(ctx: Ctx, args: string[], o: QueryOpts & { for?: string; count?: string; replay: boolean }) {
  const signal = signalOf(o.signal)
  const st = stateFrom(ctx, signal, args, o)
  const fieldList = parseFieldList(signal, o.fields)
  const max = o.count === undefined ? Infinity : Number(o.count)
  if (!(max > 0)) throw new CliError('--count: a positive number', { exitCode: EXIT.invalid })
  if (o.for !== undefined && !DURATION_RE.test(o.for)) throw new CliError('--for: a duration like 30s, 5m', { exitCode: EXIT.invalid })
  ctx.api() // signed in?
  const project = ctx.project()
  const url = `${ctx.cfg.url.replace(/^http/, 'ws')}/api/tail?project=${encodeURIComponent(project)}`
  const query = { signal, timeRange: { last: '5m' }, filters: st.filters, ...(st.search && { search: st.search }) }

  let seen = 0
  let attempt = 0
  /** rows already printed (a reconnect replays the buffer again) */
  const printed = new Set<string>()
  let skip = 0
  let done = false
  let socket: WebSocket | null = null
  return new Promise<void>((resolveAll, rejectAll) => {
    const finish = (err?: Error) => {
      if (done) return
      done = true
      socket?.close(1000)
      if (err) rejectAll(err)
      else resolveAll()
    }
    process.once('SIGINT', () => finish())
    if (o.for) setTimeout(() => finish(), durationMs(o.for)).unref()

    const connect = (first: boolean) => {
      let seq = 0
      // node's WebSocket (undici) takes headers: the token rides as Authorization, like every other request
      const ws = new WebSocket(url, { headers: { authorization: `Bearer ${ctx.cfg.token}` } } as unknown as string[])
      socket = ws
      let ping: ReturnType<typeof setInterval> | undefined
      let opened = false
      ws.onopen = () => {
        opened = true
        attempt = 0
        ws.send(JSON.stringify({ type: 'filter', seq: ++seq, query }))
        ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), PING_MS)
      }
      ws.onmessage = (ev) => {
        if (ev.data === 'pong') return
        const f = JSON.parse(String(ev.data)) as Frame
        if (f.type === 'ready') {
          if (first && !o.replay) skip = f.replayed
          if (first) ctx.note(`tailing ${signal} in ${project}${f.replayed ? ` (${f.replayed} buffered rows first)` : ''} · Ctrl-C to stop`)
          first = false
        } else if (f.type === 'rows') {
          ws.send(JSON.stringify({ type: 'ack', n: f.n }))
          for (const r of f.rows) {
            if (skip > 0) {
              skip--
              continue
            }
            const fp = fingerprint(r)
            if (printed.has(fp)) continue
            printed.add(fp)
            if (printed.size > 10_000) printed.delete(printed.values().next().value!)
            process.stdout.write((ctx.json ? JSON.stringify(fieldList.length ? Object.fromEntries(fieldList.map((x) => [x, fieldValue(signal, r, x) ?? null])) : r) : line(signal, r, fieldList)) + '\n')
            if (++seen >= max) return finish()
          }
        } else if (f.type === 'dropped') ctx.note(`${f.count} rows dropped (too slow to keep up; ${f.total} so far)`)
        else if (f.type === 'lagging') ctx.note(f.on ? 'falling behind: rows are being held' : 'caught up')
        else if (f.type === 'error') finish(new CliError(`Tail refused the filter: ${f.error}${f.issues ? ` ${f.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}` : ''}`, { exitCode: EXIT.invalid }))
      }
      ws.onerror = () => {}
      ws.onclose = (ev) => {
        clearInterval(ping)
        if (done) return
        if (ev.code === SESSION_ENDED) return finish(new CliError('The tail ended: this token was revoked or expired.', { exitCode: EXIT.auth, hint: 'Run `houston login`.' }))
        // a refused handshake never opens: check why with a plain request (401, 404, …) before retrying
        if (!opened && attempt === 0) {
          void ctx
            .api()
            .request('GET', '/api/tail', { query: { project } })
            .then(
              () => retry(),
              (e: CliError & { status?: number }) => (e.status === 426 ? retry() : finish(e)),
            )
          return
        }
        retry()
      }
    }
    const retry = () => {
      const wait = backoffMs(attempt++)
      ctx.note(`disconnected; reconnecting in ${Math.round(wait / 1000)} s`)
      setTimeout(() => !done && connect(false), wait)
    }
    connect(true)
  })
}

export function registerTail(program: Command) {
  program
    .command('tail [filters...]')
    .description('stream new logs or spans live (same filters as search; no lag)')
    .option('--signal <signal>', 'logs or spans', 'logs')
    .option('--search <text>', 'free text')
    .option('--fields <list>', 'columns to print')
    .option('--for <duration>', 'stop after this long (30s, 5m)')
    .option('--count <n>', 'stop after n rows')
    .option('--no-replay', 'skip the buffered rows of the last few minutes')
    .action(act((ctx, args: string[], o: QueryOpts & { for?: string; count?: string; replay: boolean }) => tail(ctx, args, o)))
}
