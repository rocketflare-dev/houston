// send logs|events|spans|metrics: one OTLP/JSON record to /v1/* with an ingest key (--key or HOUSTON_INGEST_KEY), to check
// that data gets in. Not the CLI token: ingest is per project, by key.
import { randomBytes } from 'node:crypto'
import chalk from 'chalk'
import type { Command } from 'commander'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { fields } from '../output.ts'

type AnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean }
export const anyValue = (v: string): AnyValue =>
  v === 'true' || v === 'false' ? { boolValue: v === 'true' } : /^-?\d+$/.test(v) ? { intValue: v } : /^-?\d+\.\d+$/.test(v) ? { doubleValue: Number(v) } : { stringValue: v }

/** `--attr k=v` (repeatable): numbers and booleans typed as such, the rest strings. */
export function attrs(list: string[] = []) {
  return list.map((kv) => {
    const i = kv.indexOf('=')
    if (i < 1) throw new CliError(`--attr ${kv}: key=value`, { exitCode: EXIT.invalid })
    return { key: kv.slice(0, i), value: anyValue(kv.slice(i + 1)) }
  })
}

export const SEVERITY: Record<string, number> = { TRACE: 1, DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17, FATAL: 21 }
const KIND: Record<string, number> = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 }
const hex = (bytes: number) => randomBytes(bytes).toString('hex')
export const nanos = (ms: number) => `${BigInt(Math.round(ms)) * 1_000_000n}`

function nsOf(v: string): number {
  const m = /^(\d+(?:\.\d+)?)(ns|us|ms|s)?$/.exec(v)
  if (!m) throw new CliError(`--duration ${v}: like 120ms, 1.5s`, { exitCode: EXIT.invalid })
  return Number(m[1]) * { ns: 1, us: 1e3, ms: 1e6, s: 1e9 }[(m[2] ?? 'ms') as 'ns']
}

export type Common = { key?: string; url?: string; service: string; env?: string; attr?: string[] }

function resource(o: Common) {
  return { attributes: [{ key: 'service.name', value: { stringValue: o.service } }, ...(o.env ? [{ key: 'deployment.environment.name', value: { stringValue: o.env } }] : [])] }
}

/** Ingest is asked for this long: a deploy must not hang on it. */
const TIMEOUT_MS = 15_000

export async function post(ctx: Ctx, o: Pick<Common, 'key' | 'url'>, path: string, payload: unknown) {
  const key = o.key ?? ctx.env.HOUSTON_INGEST_KEY
  if (!key) throw new CliError('An ingest key is needed.', { exitCode: EXIT.auth, hint: 'Pass --key hs_… or set HOUSTON_INGEST_KEY (an admin makes one: `houston keys create <name>`).' })
  const url = (o.url ?? ctx.cfg.url).replace(/\/+$/, '')
  let res: Response
  try {
    res = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch {
    throw new CliError(`Could not reach ${url}.`, { exitCode: EXIT.unavailable })
  }
  const body = (await res.json().catch(() => ({}))) as { message?: string; partialSuccess?: Record<string, unknown> }
  if (res.status === 401) throw new CliError('The ingest key was refused (unknown or revoked).', { exitCode: EXIT.auth })
  if (!res.ok) throw new CliError(`Ingest answered ${res.status}: ${body.message ?? ''}`, { exitCode: res.status >= 500 ? EXIT.unavailable : EXIT.invalid })
  const rejected = Object.entries(body.partialSuccess ?? {}).find(([k]) => k.startsWith('rejected'))?.[1]
  if (rejected && Number(rejected) > 0) throw new CliError(`Rejected: ${body.partialSuccess?.errorMessage ?? 'did not fit the schema'}`, { exitCode: EXIT.invalid, body })
  return body
}

type Resource = { attributes: { key: string; value: AnyValue }[] }
type EventRecord = { name: string; message?: string; severity: string; attributes: { key: string; value: AnyValue }[]; now: number; traceId?: string; spanId?: string }

/** Posts one event (a log record with an event name); the severity it was sent with. */
export async function postEvent(ctx: Ctx, o: Pick<Common, 'key' | 'url'>, res: Resource, e: EventRecord): Promise<string> {
  const name = e.name.trim()
  if (!name) throw new CliError('An event needs a name, like order.placed.', { exitCode: EXIT.invalid })
  const sev = e.severity.toUpperCase()
  if (!SEVERITY[sev]) throw new CliError(`--severity ${e.severity}: ${Object.keys(SEVERITY).join(' ')}`, { exitCode: EXIT.invalid })
  const record = {
    timeUnixNano: nanos(e.now),
    severityNumber: SEVERITY[sev],
    severityText: sev,
    eventName: name,
    ...(e.message && { body: { stringValue: e.message } }),
    attributes: e.attributes,
    ...(e.traceId && { traceId: e.traceId }),
    ...(e.spanId && { spanId: e.spanId }),
  }
  await post(ctx, o, '/v1/logs', { resourceLogs: [{ resource: res, scopeLogs: [{ scope: { name: 'houston-cli' }, logRecords: [record] }] }] })
  return sev
}

const common = (c: Command) =>
  c
    .option('--key <key>', 'ingest API key (default HOUSTON_INGEST_KEY)')
    .option('--url <url>', 'server (default the profile’s)')
    .option('--service <name>', 'service.name', 'houston-cli')
    .option('--env <name>', 'deployment.environment.name')
    .option('--attr <k=v...>', 'attributes (repeatable)')

export function registerSend(program: Command) {
  const send = program.command('send').description('send one test record with an ingest key (checks instrumentation end to end)')

  common(send.command('logs <message...>').description('a log record'))
    .option('--severity <level>', 'TRACE DEBUG INFO WARN ERROR FATAL', 'INFO')
    .option('--trace-id <hex32>', 'link it to a trace')
    .option('--span-id <hex16>', 'and span')
    .action(
      act(async (ctx, words: string[], o: Common & { severity: string; traceId?: string; spanId?: string }) => {
        const sev = o.severity.toUpperCase()
        if (!SEVERITY[sev]) throw new CliError(`--severity ${o.severity}: ${Object.keys(SEVERITY).join(' ')}`, { exitCode: EXIT.invalid })
        const now = Date.now()
        const record = {
          timeUnixNano: nanos(now),
          severityNumber: SEVERITY[sev],
          severityText: sev,
          body: { stringValue: words.join(' ') },
          attributes: attrs(o.attr),
          ...(o.traceId && { traceId: o.traceId }),
          ...(o.spanId && { spanId: o.spanId }),
        }
        await post(ctx, o, '/v1/logs', { resourceLogs: [{ resource: resource(o), scopeLogs: [{ scope: { name: 'houston-cli' }, logRecords: [record] }] }] })
        const out = { sent: 'log', service: o.service, severity: sev, ts: new Date(now).toISOString(), traceId: o.traceId ?? null }
        ctx.print(out, () => [fields(Object.entries(out)), chalk.dim(`Live now in \`houston tail service=${o.service}\`; searchable in a minute or two.`)].join('\n'))
      }),
    )

  common(send.command('events <name>').description('an event: a named occurrence like order.placed'))
    .option('--message <text>', 'a line for people to read')
    .option('--severity <level>', 'TRACE DEBUG INFO WARN ERROR FATAL', 'INFO')
    .option('--trace-id <hex32>', 'link it to a trace')
    .option('--span-id <hex16>', 'and span')
    .action(
      act(async (ctx, name: string, o: Common & { message?: string; severity: string; traceId?: string; spanId?: string }) => {
        const now = Date.now()
        const severity = await postEvent(ctx, o, resource(o), { name, message: o.message, severity: o.severity, attributes: attrs(o.attr), now, traceId: o.traceId, spanId: o.spanId })
        const out = { sent: 'event', service: o.service, name, severity, ts: new Date(now).toISOString(), traceId: o.traceId ?? null }
        ctx.print(out, () => [fields(Object.entries(out)), chalk.dim(`Live now in \`houston tail event_name=${name}\`; in \`houston events\` in a minute or two.`)].join('\n'))
      }),
    )

  common(send.command('spans').description('a span (a new trace, or a child with --trace-id and --parent)'))
    .option('--name <name>', 'span name', 'GET /health')
    .option('--duration <d>', 'like 120ms', '50ms')
    .option('--status <s>', 'ok, error or unset', 'ok')
    .option('--kind <k>', 'server, client, internal, producer, consumer', 'server')
    .option('--http-status <n>', 'http.response.status_code')
    .option('--route <route>', 'http.route')
    .option('--trace-id <hex32>', 'add to this trace')
    .option('--parent <hex16>', 'parent span id')
    .action(
      act(async (ctx, o: Common & { name: string; duration: string; status: string; kind: string; httpStatus?: string; route?: string; traceId?: string; parent?: string }) => {
        const end = Date.now()
        const ns = nsOf(o.duration)
        const traceId = o.traceId ?? hex(16)
        const spanId = hex(8)
        const status = { ok: 1, error: 2, unset: 0 }[o.status.toLowerCase() as 'ok']
        if (status === undefined) throw new CliError('--status: ok, error or unset', { exitCode: EXIT.invalid })
        if (!KIND[o.kind]) throw new CliError(`--kind: ${Object.keys(KIND).join(', ')}`, { exitCode: EXIT.invalid })
        const a = attrs(o.attr)
        if (o.httpStatus) a.push({ key: 'http.response.status_code', value: { intValue: o.httpStatus } })
        if (o.route) a.push({ key: 'http.route', value: { stringValue: o.route } })
        const span = {
          traceId,
          spanId,
          ...(o.parent && { parentSpanId: o.parent }),
          name: o.name,
          kind: KIND[o.kind],
          startTimeUnixNano: `${BigInt(end) * 1_000_000n - BigInt(Math.round(ns))}`,
          endTimeUnixNano: nanos(end),
          attributes: a,
          status: { code: status },
        }
        await post(ctx, o, '/v1/traces', { resourceSpans: [{ resource: resource(o), scopeSpans: [{ scope: { name: 'houston-cli' }, spans: [span] }] }] })
        const out = { sent: 'span', service: o.service, name: o.name, traceId, spanId, ts: new Date(end - ns / 1e6).toISOString() }
        ctx.print(out, () => [fields(Object.entries(out)), chalk.dim(`In a minute or two: houston trace ${traceId} --ts ${end}`)].join('\n'))
      }),
    )

  common(send.command('metrics <name> <value>').description('one gauge (or --sum) data point'))
    .option('--unit <unit>', 'unit, e.g. ms, By, 1')
    .option('--sum', 'a monotonic cumulative sum instead of a gauge')
    .action(
      act(async (ctx, name: string, value: string, o: Common & { unit?: string; sum?: boolean }) => {
        const v = Number(value)
        if (!Number.isFinite(v)) throw new CliError(`${value}: a number`, { exitCode: EXIT.invalid })
        const now = Date.now()
        const point = { timeUnixNano: nanos(now), startTimeUnixNano: nanos(now - 60_000), asDouble: v, attributes: attrs(o.attr) }
        const metric = { name, ...(o.unit && { unit: o.unit }), ...(o.sum ? { sum: { dataPoints: [point], aggregationTemporality: 2, isMonotonic: true } } : { gauge: { dataPoints: [point] } }) }
        await post(ctx, o, '/v1/metrics', { resourceMetrics: [{ resource: resource(o), scopeMetrics: [{ scope: { name: 'houston-cli' }, metrics: [metric] }] }] })
        const out = { sent: 'metric', service: o.service, name, value: v, ts: new Date(now).toISOString() }
        ctx.print(out, () => fields(Object.entries(out)))
      }),
    )
}
