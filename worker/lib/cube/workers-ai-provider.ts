// drizzle-cube's agent on Workers AI: an LLMProvider over runModel (worker/lib/model.ts, the only path to a model).
// It doesn't stream: each turn is one model call, emitted as one burst of events (text, then each tool call with its
// parsed input, then why it stopped). Tool results go back as `tool` messages, with a note appended when `noteFor` has
// one (the notebook window, worker/lib/cube/agent.ts).
import type { ContentBlock, InternalMessage, LLMProvider, LLMStreamParams, NormalizedEvent, ToolDefinition, ToolResult } from 'drizzle-cube/server'
import { ModelError, type ChatMessage, type ModelResult, type RunModel, type Tool, type ToolCall } from '../model'

/** What formatToolResults returns; the agent loop pushes it into its history as is, and formatMessages passes it on. */
type ToolMessage = { role: 'tool'; toolCallId: string; content: string }

export type ProviderHooks = {
  /** After each model call: how long it took, and whether it answered. */
  onCall?(r: { ms: number; ok: boolean }): void
  /** Words to add to a tool's result before the model reads it (null: none). */
  noteFor?(name: string, input: Record<string, unknown>): string | null
}

const isTool = (m: unknown): m is ToolMessage => !!m && typeof m === 'object' && (m as { role?: unknown }).role === 'tool'

export class WorkersAiProvider implements LLMProvider {
  /** Tool call ids seen in this conversation (model ids repeat across turns: call_0 …), and each call's name and input. */
  private calls = new Map<string, { name: string; input: Record<string, unknown> }>()

  constructor(
    private run: RunModel,
    private hooks: ProviderHooks = {},
  ) {}

  async createStream(p: LLMStreamParams): Promise<AsyncIterable<unknown>> {
    const { messages } = this.formatMessages(p.messages, p.system)
    const t0 = Date.now()
    let r: ModelResult
    try {
      r = await this.run({ model: p.model, messages, tools: this.formatTools(p.tools), maxTokens: p.maxTokens, temperature: 0 })
    } catch (e) {
      this.hooks.onCall?.({ ms: e instanceof ModelError ? e.ms : Date.now() - t0, ok: false })
      throw e
    }
    this.hooks.onCall?.({ ms: r.ms, ok: true })
    return (async function* () {
      yield r
    })()
  }

  async *parseStreamEvents(stream: AsyncIterable<unknown>): AsyncGenerator<NormalizedEvent> {
    for await (const raw of stream) {
      const r = raw as ModelResult
      if (r.text) yield { type: 'text_delta', text: r.text }
      for (const c of r.toolCalls) {
        const id = this.uniqueId(c)
        const ok = !!c.arguments && typeof c.arguments === 'object' && !Array.isArray(c.arguments)
        const input = ok ? (c.arguments as Record<string, unknown>) : {}
        this.calls.set(id, { name: c.name, input })
        yield { type: 'tool_use_start', id, name: c.name }
        yield { type: 'tool_use_end', id, input, ...(!ok && { parseError: true }) }
      }
      yield { type: 'message_meta', stopReason: r.toolCalls.length ? 'tool_calls' : (r.finish ?? 'stop'), inputTokens: r.usage?.inputTokens, outputTokens: r.usage?.outputTokens }
    }
  }

  formatTools(tools: ToolDefinition[]): Tool[] {
    return tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
  }

  formatMessages(messages: InternalMessage[], system: string): { messages: ChatMessage[] } {
    const out: ChatMessage[] = [{ role: 'system', content: system }]
    for (const m of messages) {
      // our own formatToolResults output, pushed back verbatim by the loop
      const raw: unknown = m
      if (isTool(raw)) {
        out.push({ role: 'tool', toolCallId: raw.toolCallId, content: raw.content })
        continue
      }
      if (m.role === 'tool_result') continue // another provider's shape: never ours
      if (typeof m.content === 'string') {
        out.push(m.role === 'assistant' ? { role: 'assistant', content: m.content } : { role: 'user', content: m.content })
        continue
      }
      const blocks = m.content as ContentBlock[]
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')
      if (m.role === 'user') {
        out.push({ role: 'user', content: text })
        continue
      }
      const toolCalls: ToolCall[] = blocks.filter((b) => b.type === 'tool_use' && b.id && b.name).map((b) => ({ id: b.id, name: b.name!, arguments: b.input ?? {} }))
      for (const c of toolCalls) if (!this.calls.has(c.id!)) this.calls.set(c.id!, { name: c.name, input: c.arguments as Record<string, unknown> })
      out.push({ role: 'assistant', content: text, ...(toolCalls.length && { toolCalls }) })
    }
    return { messages: out }
  }

  formatToolResults(results: ToolResult[]): ToolMessage[] {
    return results.map((r) => {
      const call = this.calls.get(r.toolUseId)
      const note = call && !r.isError ? this.hooks.noteFor?.(call.name, call.input) : null
      return { role: 'tool', toolCallId: r.toolUseId, content: note ? `${r.content}\n[NOTE: ${note}]` : r.content }
    })
  }

  shouldContinue(stopReason: string) {
    return stopReason === 'tool_calls'
  }

  isTruncated(stopReason: string) {
    return stopReason === 'length'
  }

  formatError(error: unknown): string {
    if (error instanceof ModelError) {
      if (error.kind === 'not_configured') return 'Notebooks need the Workers AI binding (AI), which this server doesn’t have.'
      if (error.kind === 'unsupported_model') return 'The server’s NOTEBOOK_MODEL isn’t a supported model.'
      if (error.kind === 'bad_response') return 'The model gave an answer that couldn’t be read. Try again.'
      return 'The model is unavailable right now. Try again shortly.'
    }
    return 'The question failed. Try again.'
  }

  /** The model's id for a call, unless this conversation already used it (then a fresh one). */
  private uniqueId(c: ToolCall): string {
    let id = c.id || `call_${this.calls.size}`
    for (let n = 1; this.calls.has(id); n++) id = `${c.id || 'call'}_${this.calls.size + n}`
    return id
  }
}
