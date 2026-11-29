// notebooks ask (alias `notebook ask`): one question to the notebook agent (POST /api/cube/agent/chat), its SSE stream
// shown as it arrives: the agent's text, each tool call and a short summary of its result, the charts and notes it adds.
// --notebook <id> continues a notebook (its scope and conversation) and saves the exchange back to it; --json is NDJSON.
import chalk from 'chalk'
import type { Command } from 'commander'
import type { CubeItem } from '../../../shared/cube-items.ts'
import { parseTimeRange, CliSyntaxError } from '../../../shared/query/cli-filters.ts'
import { rangeHeader } from '../../../shared/query/range.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { inert } from '../output.ts'

export type AgentEvent = { type: string; data?: unknown }
type ToolCall = { id: string; name: string; input?: unknown; result?: unknown; status: 'running' | 'complete' | 'error' }
type Message = { id: string; role: 'user' | 'assistant'; content: string; toolCalls?: ToolCall[]; error?: string; timestamp: number }
type Block = { id: string; type: 'portlet' | 'markdown'; [k: string]: unknown }
export type NotebookConfig = { blocks: Block[]; messages: Message[] }

/** The events in an SSE byte stream: `data: <json>` blocks separated by a blank line (others skipped). */
export async function* sseEvents(chunks: AsyncIterable<Uint8Array | string>): AsyncGenerator<AgentEvent> {
  const dec = new TextDecoder()
  let buf = ''
  const parse = function* (block: string) {
    const data = block
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n')
    if (!data) return
    try {
      const e = JSON.parse(data)
      if (e && typeof e === 'object' && typeof e.type === 'string') yield e as AgentEvent
    } catch {
      // not an event
    }
  }
  for await (const c of chunks) {
    buf += typeof c === 'string' ? c : dec.decode(c, { stream: true })
    const parts = buf.split(/\r?\n\r?\n/)
    buf = parts.pop() ?? ''
    for (const p of parts) yield* parse(p)
  }
  if (buf.trim()) yield* parse(buf)
}

/** The exchange the stream makes, as the notebook page stores it: the assistant message and the blocks added. */
export function transcript(question: string, now = Date.now()) {
  const user: Message = { id: `msg-${now}`, role: 'user', content: question, timestamp: now }
  const reply: Message = { id: `msg-${now + 1}`, role: 'assistant', content: '', toolCalls: [], timestamp: now }
  const blocks: Block[] = []
  return {
    user,
    reply,
    blocks,
    apply(e: AgentEvent) {
      const d = (e.data ?? {}) as Record<string, unknown>
      if (e.type === 'text_delta' && typeof e.data === 'string') reply.content += e.data
      else if (e.type === 'tool_use_start') reply.toolCalls!.push({ id: String(d.id), name: String(d.name), status: 'running' })
      else if (e.type === 'tool_use_result') {
        const c = reply.toolCalls!.find((x) => x.id === d.id)
        if (c) Object.assign(c, { input: d.input, result: d.result, status: d.isError ? 'error' : 'complete' })
      } else if (e.type === 'add_portlet') blocks.push({ ...d, type: 'portlet' } as Block)
      else if (e.type === 'update_portlet') {
        const i = blocks.findIndex((b) => b.id === d.id)
        if (i >= 0) blocks[i] = { ...blocks[i], ...d, type: 'portlet' }
      } else if (e.type === 'add_markdown') blocks.push({ ...d, type: 'markdown' } as Block)
      else if (e.type === 'error') reply.error = String(d.message ?? 'failed')
    },
  }
}

/** A notebook's messages as the agent's history (role, content, tool calls). */
export const historyOf = (messages: Message[]) => messages.map((m) => ({ role: m.role, content: m.content, ...(m.toolCalls?.length && { toolCalls: m.toolCalls }) }))

/** One line (or a few) for a tool result: rows for a query, else the first line; errors in red. */
export function resultSummary(name: string, result: unknown, isError: boolean): string {
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? '')
  if (isError) return chalk.red(`  ✗ ${name}: ${inert(text.split('\n')[0]).slice(0, 200)}`)
  if (name === 'execute_query') {
    try {
      const r = JSON.parse(text.slice(0, text.lastIndexOf('}') + 1)) as { rowCount?: number; data?: Record<string, unknown>[] }
      const rows = (r.data ?? []).slice(0, 5).map((row) => '      ' + inert(Object.entries(row).map(([k, v]) => `${k.split('.').pop()}=${v}`).join('  ')).slice(0, 160))
      return [chalk.dim(`  ✓ ${name}: ${r.rowCount ?? 0} rows`), ...rows].join('\n')
    } catch {
      // fall through to the plain line
    }
  }
  return chalk.dim(`  ✓ ${name}`)
}

/** The human rendering of one event (null: nothing to show). */
export function renderEvent(e: AgentEvent): string | null {
  const d = (e.data ?? {}) as Record<string, unknown>
  switch (e.type) {
    case 'text_delta':
      return typeof e.data === 'string' ? inert(e.data) : null
    case 'tool_use_start':
      return chalk.dim(`\n→ ${inert(String(d.name))}`)
    case 'tool_use_result':
      return resultSummary(String(d.name), d.result, !!d.isError)
    case 'add_portlet':
      return chalk.cyan(`▣ chart: ${inert(String(d.title ?? ''))} (${inert(String(d.chartType ?? ''))})`)
    case 'update_portlet':
      return chalk.cyan(`▣ chart updated: ${inert(String(d.title ?? ''))}`)
    case 'add_markdown':
      return `${d.title ? chalk.bold(inert(String(d.title))) + '\n' : ''}${inert(String(d.content ?? ''))}`
    case 'dashboard_saved':
      return chalk.cyan(`▣ dashboard proposed: ${inert(String(d.title ?? ''))} (save it from the notebook page)`)
    case 'turn_complete':
      return ''
    case 'error':
      return chalk.red(`error ${inert(String(d.message ?? ''))}`)
    default:
      return null
  }
}

const enc = encodeURIComponent

type Opts = { notebook?: string; since?: string; from?: string; to?: string }

async function ask(ctx: Ctx, question: string, o: Opts) {
  const q = question.trim()
  if (!q) throw new CliError('Ask a question.', { exitCode: EXIT.invalid })
  const api = ctx.api()
  let nb: CubeItem<NotebookConfig> | null = null
  if (o.notebook) {
    if (ctx.flags.project) throw new CliError('Give --notebook or --project, not both: a notebook has its own scope.', { exitCode: EXIT.invalid })
    nb = (await api.request<{ notebook: CubeItem<NotebookConfig> }>('GET', `/api/notebooks/${enc(o.notebook)}`)).notebook
  }
  const headers: Record<string, string> = {}
  const project = nb ? nb.project?.id : ctx.flags.project
  if (project) headers['X-Houston-Project'] = project
  if (o.since || o.from || o.to) {
    try {
      headers['X-Houston-Range'] = rangeHeader(parseTimeRange(o))
    } catch (e) {
      if (e instanceof CliSyntaxError) throw new CliError(e.message, { exitCode: EXIT.invalid })
      throw e
    }
  }
  const messages = nb?.config?.messages ?? []
  const res = await api.stream('POST', '/api/cube/agent/chat', { body: { message: q, ...(messages.length && { history: historyOf(messages) }) }, headers })
  if (!res.body) throw new CliError('The server sent no answer.', { exitCode: EXIT.unavailable })
  const t = transcript(q)
  for await (const e of sseEvents(res.body as unknown as AsyncIterable<Uint8Array>)) {
    t.apply(e)
    if (ctx.json) {
      process.stdout.write(JSON.stringify(e) + '\n')
      continue
    }
    const line = renderEvent(e)
    if (line !== null) process.stdout.write(e.type === 'text_delta' ? line : line + '\n')
  }
  if (!ctx.json) process.stdout.write('\n')
  if (nb) {
    const config: NotebookConfig = { blocks: [...(nb.config?.blocks ?? []), ...t.blocks], messages: [...messages, t.user, t.reply] }
    await api.request('PATCH', `/api/notebooks/${enc(nb.id)}`, { body: { config } })
    ctx.note(`Saved to "${nb.name}": ${ctx.cfg.url}/notebooks/${nb.id}`)
  }
  if (t.reply.error) throw new CliError(t.reply.error, { exitCode: EXIT.unavailable })
}

/** `ask` on the notebooks group. */
export function registerNotebookAsk(group: Command) {
  group
    .command('ask <question>')
    .description('ask the notebook agent; streams its text, tool calls and charts (every project unless --project or --notebook)')
    .option('--notebook <id>', 'continue this notebook (its scope and conversation) and save the exchange to it')
    .option('--since <duration>', 'the window it may read: the last 15m, 2h, 7d… (default 24h)')
    .option('--from <time>', 'window start: epoch ms, ISO time or a duration ago')
    .option('--to <time>', 'window end (default now)')
    .action(act(async (ctx, question: string, o: Opts) => ask(ctx, question, o)))
}
