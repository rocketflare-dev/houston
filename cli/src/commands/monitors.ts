// monitors: list, get, create, edit, delete, mute, unmute, test, events, series. A spec comes from flags (or --spec
// <file|->, JSON as the API takes it); `test` and `series` without an id evaluate flags that aren't saved yet.
import { readFile } from 'node:fs/promises'
import chalk from 'chalk'
import type { Command } from 'commander'
import { COMPARISON_LABEL, COMPARISONS, DEFAULT_INTERVAL_MS, DEFAULT_WINDOW_MS, INTERVALS, RENOTIFY, WINDOWS, type MonitorSpecInput } from '../../../shared/monitors.ts'
import { specOf } from '../../../shared/monitor-draft.ts'
import { ALL_PROJECTS } from '../../../shared/project-scope.ts'
import type { ProjectRef } from '../../../shared/types.ts'
import { durationMs } from '../../../shared/query/ast.ts'
import type { MonitorSeriesResponse, MonitorTestResponse } from '../../../shared/query/responses.ts'
import { CliSyntaxError, formatFilter, parseAgg, parseFieldList, parseFilters } from '../../../shared/query/cli-filters.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { day, fields, stateStyle, table, when } from '../output.ts'
import { aggValue, signalOf } from './search.ts'

const enc = encodeURIComponent

type Spec = Required<Pick<MonitorSpecInput, 'name' | 'signal' | 'agg' | 'op' | 'threshold' | 'windowMs' | 'intervalMs'>> & Omit<MonitorSpecInput, 'name' | 'signal' | 'agg' | 'op' | 'threshold' | 'windowMs' | 'intervalMs'>
type Monitor = Spec & {
  id: string
  mutedUntil: number | null
  status: { state: string; since: number; lastValue: number | null; lastEvalAt: number | null; nextEvalAt: number; errors: number; lastError: string | null }
}
type ListedMonitor = Monitor & { project: ProjectRef }
type Group = { key: string; state: string; since: number; value: number | null; open: boolean }

type SpecOpts = {
  spec?: string
  name?: string
  signal?: string
  search?: string
  agg?: string
  by?: string
  op?: string
  threshold?: string
  recovery?: string
  window?: string
  every?: string
  renotify?: string
  channel?: string[]
  enabled?: boolean
}

/** 300000 → 5m, 3600000 → 1h */
const span = (ms: number) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : `${ms / 60_000}m`)

const MUTE_FOREVER = 8_640_000_000_000_000
/** A monitor id, as opposed to the first filter of an unsaved spec. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const pickMs = (flag: string, v: string, list: number[]) => {
  const ms = durationMs(v)
  if (!list.includes(ms)) throw new CliError(`${flag} ${v}: one of ${list.map(span).join(', ')}`, { exitCode: EXIT.invalid })
  return ms
}
const num = (flag: string, v: string) => {
  const n = Number(v)
  if (v.trim() === '' || !Number.isFinite(n)) throw new CliError(`${flag} ${v}: a number`, { exitCode: EXIT.invalid })
  return n
}

/** The spec from flags over `base` (an existing monitor or --spec); filters replace the base's when given. */
async function specFrom(args: string[], o: SpecOpts, base?: Partial<Spec>): Promise<Partial<Spec>> {
  let s: Partial<Spec> = { ...base }
  if (o.spec) {
    const text = o.spec === '-' ? await new Promise<string>((r) => {
      let d = ''
      process.stdin.setEncoding('utf8').on('data', (c) => (d += c)).on('end', () => r(d))
    }) : await readFile(o.spec, 'utf8')
    try {
      s = { ...s, ...(JSON.parse(text) as Partial<Spec>) }
    } catch {
      throw new CliError(`--spec ${o.spec}: not JSON`, { exitCode: EXIT.invalid })
    }
  }
  try {
    const signal = o.signal ? signalOf(o.signal) : (s.signal ?? 'logs')
    s.signal = signal
    if (o.name) s.name = o.name
    if (args.length) s.filters = parseFilters(signal, args)
    if (o.search !== undefined) s.search = o.search || undefined
    if (o.agg) s.agg = parseAgg(signal, o.agg)
    if (!s.agg) s.agg = { fn: 'count' }
    if (o.by !== undefined) s.groupBy = o.by ? parseFieldList(signal, o.by)[0] : undefined
  } catch (e) {
    if (e instanceof CliSyntaxError) throw new CliError(e.message, { exitCode: EXIT.invalid })
    throw e
  }
  if (o.op) {
    const op = ({ '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' } as Record<string, string>)[o.op] ?? o.op
    if (!(COMPARISONS as readonly string[]).includes(op)) throw new CliError(`--op ${o.op}: gt, gte, lt or lte`, { exitCode: EXIT.invalid })
    s.op = op as Spec['op']
  }
  s.op ??= 'gt'
  if (o.threshold !== undefined) s.threshold = num('--threshold', o.threshold)
  if (o.recovery !== undefined) s.recovery = o.recovery === '' || o.recovery === 'none' ? null : num('--recovery', o.recovery)
  if (o.window) s.windowMs = pickMs('--window', o.window, WINDOWS)
  s.windowMs ??= DEFAULT_WINDOW_MS
  if (o.every) s.intervalMs = pickMs('--every', o.every, INTERVALS)
  s.intervalMs ??= DEFAULT_INTERVAL_MS
  if (o.renotify !== undefined) s.renotifyMs = o.renotify === 'none' ? null : pickMs('--renotify', o.renotify, RENOTIFY)
  if (o.channel?.length) s.channelIds = o.channel
  if (o.enabled !== undefined) s.enabled = o.enabled
  return s
}

export const condition = (m: Pick<Partial<Spec>, 'agg' | 'op' | 'threshold' | 'groupBy' | 'windowMs'>) =>
  `${m.agg?.fn}${m.agg?.field ? `(${m.agg.field})` : ''} ${COMPARISON_LABEL[m.op ?? 'gt']} ${m.threshold}${m.groupBy ? ` per ${m.groupBy}` : ''} over ${span(m.windowMs ?? 0)}`

export const muted = (m: Pick<Monitor, 'mutedUntil'>) => (m.mutedUntil && m.mutedUntil > Date.now() ? (m.mutedUntil >= MUTE_FOREVER ? 'muted' : `muted until ${day(m.mutedUntil)}`) : '')

const specOptions = (c: Command) =>
  c
    .option('--spec <file>', 'a JSON spec (as the API takes it); - reads stdin; flags override it')
    .option('--name <name>', 'monitor name')
    .option('--signal <signal>', 'logs or spans')
    .option('--search <text>', 'free text')
    .option('--agg <fn[:field]>', 'what to measure (default count): error_ratio, p95:duration_ns, …')
    .option('--by <field>', 'alert per value of this field (one group-by)')
    .option('--op <op>', 'gt, gte, lt, lte (or > >= < <=); default gt')
    .option('--threshold <n>', 'alert when the value passes this')
    .option('--recovery <n>', 'resolve only past this (hysteresis); none to clear')
    .option('--window <d>', 'evaluation window: 1m 2m 5m 10m 15m 30m 1h 2h 3h 6h 12h 24h (default 5m)')
    .option('--every <d>', 'how often: 1m 2m 5m 10m 15m 30m 1h (default 5m)')
    .option('--renotify <d>', 'remind while firing: 30m 1h 2h 4h 12h 24h, or none')
    .option('--channel <id...>', 'channel ids to notify (see `houston channels list`)')
    .option('--enabled', 'evaluate it')
    .option('--disabled', 'don’t evaluate it')

const enabledOf = (o: SpecOpts & { disabled?: boolean }) => ({ ...o, enabled: o.disabled ? false : o.enabled ? true : undefined })

function testedText(spec: Partial<Spec>, r: MonitorTestResponse) {
  return [
    fields([
      ['window', `${when(r.window.from)} → ${when(r.window.to)}`],
      ['state', stateStyle(r.state)(r.state)],
      ['value', aggValue(spec.agg?.fn ?? 'count', spec.agg?.field, r.value)],
      ['would notify', r.notices ? `${r.notices} notice${r.notices === 1 ? '' : 's'}` : 'nothing'],
    ]),
    ...(r.groups.length
      ? ['', table(r.groups, [{ header: 'GROUP', value: (g) => g.key || '(all)' }, { header: 'STATE', value: (g) => g.state, style: (t, g) => stateStyle(g.state)(t) }, { header: 'VALUE', value: (g) => aggValue(spec.agg?.fn ?? 'count', spec.agg?.field, g.value), right: true }])]
      : []),
    ...(r.truncated ? [chalk.dim('(only the worst 20 groups are checked)')] : []),
  ].join('\n')
}

function seriesText(spec: Partial<Spec>, r: MonitorSeriesResponse) {
  const vals = r.buckets.map((b) => Number(b.value)).filter(Number.isFinite)
  const max = Math.max(1, spec.threshold ?? 0, ...vals)
  const at = Math.round(((spec.threshold ?? 0) / max) * 30)
  return [
    chalk.dim(`${condition(spec)}; ┆ marks the threshold`),
    table(r.buckets, [
      { header: 'WINDOW', value: (b) => when(b.bucket) },
      ...(spec.groupBy ? [{ header: spec.groupBy.toUpperCase(), value: (b: Record<string, unknown>) => b[spec.groupBy!] ?? (b.other ? '(other)' : '-') }] : []),
      { header: 'VALUE', value: (b) => aggValue(spec.agg?.fn ?? 'count', spec.agg?.field, b.value), right: true },
      {
        header: '',
        value: (b) => {
          const n = Math.round((Number(b.value) / max) * 30)
          const s = '█'.repeat(Math.max(0, n)).padEnd(31)
          return s.slice(0, at) + '┆' + s.slice(at + 1)
        },
      },
    ], '(no data)'),
  ].join('\n')
}

export function registerMonitors(program: Command) {
  const mon = program.command('monitors').description('alerts on a query: list, create, edit, mute, test')
  const q = (ctx: Ctx) => ({ project: ctx.project() })

  mon.command('list').description('list the project’s monitors').option('--all-projects', 'every project, not one').action(
    act(async (ctx, o: { allProjects?: boolean }) => {
      const project = ctx.projects(o.allProjects)
      const r = await ctx.api().request<{ monitors: ListedMonitor[] }>('GET', '/api/monitors', { query: { project } })
      ctx.print(r, () => table(r.monitors, [
        { header: 'ID', value: (m) => m.id },
        ...(project === ALL_PROJECTS ? [{ header: 'PROJECT', value: (m: ListedMonitor) => m.project.slug }] : []),
        { header: 'NAME', value: (m) => m.name, max: 36 },
        { header: 'STATE', value: (m) => (m.enabled === false ? 'disabled' : m.status.state), style: (t, m) => (m.enabled === false ? chalk.dim(t) : stateStyle(m.status.state)(t)) },
        { header: 'LAST', value: (m) => aggValue(m.agg.fn, m.agg.field, m.status.lastValue), right: true },
        { header: 'CHECKED', value: (m) => day(m.status.lastEvalAt) },
        { header: 'MUTED', value: (m) => muted(m) },
        { header: 'CONDITION', value: (m) => condition(m) },
      ], 'No monitors. Create one: houston monitors create --name … --agg error_ratio --threshold 0.02'))
    }),
  )

  mon.command('get <id>').description('a monitor: condition, state and per-group state').action(
    act(async (ctx, id: string) => {
      const r = await ctx.api().request<{ monitor: Monitor; groups: Group[] }>('GET', `/api/monitors/${enc(id)}`, { query: q(ctx) })
      const m = r.monitor
      ctx.print(r, () => [
        fields([
          ['name', m.name],
          ['id', m.id],
          ['signal', m.signal],
          ['filters', m.filters?.length ? m.filters.map(formatFilter).join(' ') : '-'],
          ['search', m.search],
          ['condition', condition(m)],
          ['recovery', m.recovery],
          ['every', span(m.intervalMs)],
          ['state', `${m.status.state} since ${day(m.status.since)}${m.status.lastError ? ` (${m.status.lastError})` : ''}`],
          ['last value', aggValue(m.agg.fn, m.agg.field, m.status.lastValue)],
          ['checked', day(m.status.lastEvalAt)],
          ['muted', muted(m) || 'no'],
          ['enabled', m.enabled !== false ? 'yes' : 'no'],
          ['channels', m.channelIds?.join(', ') || '-'],
        ]),
        ...(r.groups.length ? ['', table(r.groups, [{ header: 'GROUP', value: (g) => g.key || '(all)' }, { header: 'STATE', value: (g) => g.state, style: (t, g) => stateStyle(g.state)(t) }, { header: 'SINCE', value: (g) => day(g.since) }, { header: 'VALUE', value: (g) => aggValue(m.agg.fn, m.agg.field, g.value), right: true }])] : []),
      ].join('\n'))
    }),
  )

  specOptions(mon.command('create [filters...]').description('create a monitor: houston monitors create --name "5xx" --signal spans \'http_status>=500\' --threshold 10'))
    .action(
      act(async (ctx, args: string[], o: SpecOpts & { disabled?: boolean }) => {
        const spec = await specFrom(args, enabledOf(o))
        if (!spec.name) throw new CliError('--name is required.', { exitCode: EXIT.invalid })
        if (spec.threshold === undefined) throw new CliError('--threshold is required.', { exitCode: EXIT.invalid })
        const r = await ctx.api().request<{ monitor: Monitor }>('POST', '/api/monitors', { query: q(ctx), body: spec })
        ctx.print(r, () => `Created ${r.monitor.name} (${r.monitor.id}): ${condition(r.monitor)}. It is checked from now; see \`houston monitors get ${r.monitor.id}\`.`)
      }),
    )

  specOptions(mon.command('edit <id> [filters...]').description('change a monitor: only the flags given change (filters, when given, replace)'))
    .action(
      act(async (ctx, id: string, args: string[], o: SpecOpts & { disabled?: boolean }) => {
        const { monitor } = await ctx.api().request<{ monitor: Monitor }>('GET', `/api/monitors/${enc(id)}`, { query: q(ctx) })
        const spec = await specFrom(args, enabledOf(o), specOf(monitor))
        const r = await ctx.api().request<{ monitor: Monitor }>('PUT', `/api/monitors/${enc(id)}`, { query: q(ctx), body: spec })
        ctx.print(r, () => `Saved ${r.monitor.name}: ${condition(r.monitor)}.`)
      }),
    )

  mon.command('delete <id>').description('delete a monitor').action(act(async (ctx, id: string) => ctx.print(await ctx.api().request('DELETE', `/api/monitors/${enc(id)}`, { query: q(ctx) }), () => `Deleted ${id}.`)))

  mon
    .command('mute <id>')
    .description('no notifications (it is still evaluated)')
    .option('--for <duration>', 'for this long (≤ 30d); default until unmuted')
    .action(
      act(async (ctx, id: string, o: { for?: string }) => {
        const forMs = o.for === undefined ? undefined : durationMs(o.for)
        if (o.for !== undefined && !(forMs! > 0)) throw new CliError('--for: a duration like 30m, 2h, 1d', { exitCode: EXIT.invalid })
        const r = await ctx.api().request<{ monitor: Monitor }>('POST', `/api/monitors/${enc(id)}/mute`, { query: q(ctx), body: forMs === undefined ? {} : { forMs } })
        ctx.print(r, () => `${r.monitor.name}: ${muted(r.monitor)}.`)
      }),
    )
  mon.command('unmute <id>').description('notify again').action(act(async (ctx, id: string) => {
    const r = await ctx.api().request<{ monitor: Monitor }>('POST', `/api/monitors/${enc(id)}/unmute`, { query: q(ctx), body: {} })
    ctx.print(r, () => `${r.monitor.name}: unmuted.`)
  }))

  specOptions(mon.command('test [id] [filters...]').description('evaluate now without saving anything: a monitor by id, or a spec from flags'))
    .action(
      act(async (ctx, id: string | undefined, args: string[], o: SpecOpts & { disabled?: boolean }) => {
        if (id && UUID.test(id)) {
          const { monitor } = await ctx.api().request<{ monitor: Monitor }>('GET', `/api/monitors/${enc(id)}`, { query: q(ctx) })
          const r = await ctx.api().request<MonitorTestResponse>('POST', `/api/monitors/${enc(id)}/test`, { query: q(ctx), body: {} })
          return ctx.print(r, () => testedText(monitor, r))
        }
        const spec = await specFrom(id ? [id, ...args] : args, enabledOf(o))
        if (spec.threshold === undefined) throw new CliError('--threshold is required to test a spec.', { exitCode: EXIT.invalid })
        const r = await ctx.api().request<MonitorTestResponse>('POST', '/api/monitors/test', { query: q(ctx), body: { spec } })
        ctx.print(r, () => testedText(spec, r))
      }),
    )

  mon
    .command('events <id>')
    .description('state changes, newest first')
    .option('--limit <n>', 'at most (≤ 200)', '50')
    .option('--before <ms>', 'older than this (epoch ms), for paging')
    .action(
      act(async (ctx, id: string, o: { limit: string; before?: string }) => {
        type Ev = { at: number; group: string | null; from: string | null; to: string; value: number | null; notice: string | null; error: string | null }
        const r = await ctx.api().request<{ events: Ev[] }>('GET', `/api/monitors/${enc(id)}/events`, { query: { ...q(ctx), limit: o.limit, before: o.before } })
        ctx.print(r, () => table(r.events, [
          { header: 'AT', value: (e) => when(e.at) },
          { header: 'GROUP', value: (e) => (e.group === null ? '(monitor)' : e.group || '(all)') },
          { header: 'CHANGE', value: (e) => `${e.from ?? '-'} → ${e.to}`, style: (t, e) => stateStyle(e.to)(t) },
          { header: 'VALUE', value: (e) => e.value, right: true },
          { header: 'NOTICE', value: (e) => e.notice ?? e.error },
        ], 'No events yet.'))
      }),
    )

  specOptions(mon.command('series [id] [filters...]').description('the value per window over the last hours: a monitor by id, or a spec from flags'))
    .option('--hours <n>', '1, 3, 6, 12 or 24', '3')
    .action(
      act(async (ctx, id: string | undefined, args: string[], o: SpecOpts & { disabled?: boolean; hours: string }) => {
        if (id && UUID.test(id)) {
          const { monitor } = await ctx.api().request<{ monitor: Monitor }>('GET', `/api/monitors/${enc(id)}`, { query: q(ctx) })
          const r = await ctx.api().request<MonitorSeriesResponse>('GET', `/api/monitors/${enc(id)}/series`, { query: { ...q(ctx), hours: o.hours } })
          return ctx.print(r, () => seriesText(monitor, r))
        }
        const spec = await specFrom(id ? [id, ...args] : args, enabledOf(o))
        spec.threshold ??= 0
        const r = await ctx.api().request<MonitorSeriesResponse>('POST', '/api/monitors/series', { query: q(ctx), body: { spec, hours: Number(o.hours) } })
        ctx.print(r, () => seriesText(spec, r))
      }),
    )
}
