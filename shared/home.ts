// What Home makes of the overview (`GET /api/overview`) and of its three cube queries: the answer to its question, the
// questions it suggests, each project's card, the latest deploys. Pure; the page only draws it.
import { formatCount, formatPercent, toMs } from './format.ts'
import { DEPLOY_EVENT, issuesHref } from './issues/view.ts'
import { monitorHref, monitorsHref } from './monitors.ts'
import { OVERVIEW_LAST, type OverviewMonitor, type OverviewProject, type OverviewResponse } from './overview.ts'

// --- the cube queries ---

/**
 * Where Home posts them: every project (no X-Houston-Project), over the overview's window. As `?last=`, never
 * X-Houston-Range: that header gap-fills time series, and a deploy list has gaps.
 */
export const HOME_LOAD_PATH = `/cube/load?last=${OVERVIEW_LAST}`
export const DEPLOYS_SHOWN = 8

const SERVER_SPANS = [{ member: 'Spans.kind', operator: 'equals', values: ['SERVER'] }]

/** Requests answered (SERVER spans), how many failed and how slow, per project. */
export const TRAFFIC_QUERY = {
  measures: ['Spans.requests', 'Spans.errorPercent', 'Spans.p95DurationMs'],
  dimensions: ['Spans.project'],
  filters: SERVER_SPANS,
}

/** The same requests by the hour, for the bars. Apart from the totals, as a p95 can't be made from hourly ones. */
export const HOURLY_QUERY = {
  measures: ['Spans.requests', 'Spans.errorCount'],
  dimensions: ['Spans.project'],
  timeDimensions: [{ dimension: 'Spans.ts', granularity: 'hour', fillMissingDates: false }],
  filters: SERVER_SPANS,
  // Basin's most: 25 rows a project
  limit: 10_000,
}

/** The latest finished deploys, to the minute (the cubes list groups, not rows). */
export const DEPLOYS_QUERY = {
  measures: ['Logs.count'],
  dimensions: ['Logs.project', 'Logs.service', 'Logs.env', 'Logs.serviceVersion', 'Logs.severity'],
  timeDimensions: [{ dimension: 'Logs.ts', granularity: 'minute', fillMissingDates: false }],
  filters: [{ member: 'Logs.eventName', operator: 'equals', values: [DEPLOY_EVENT] }],
  order: { 'Logs.ts': 'desc' },
  limit: DEPLOYS_SHOWN,
}

export type CubeRow = Record<string, unknown>
/** What `/api/cube/load` answers, as far as Home reads it. */
export type CubeLoadResponse = { results: { data: CubeRow[] }[] }

const rowsOf = (r: CubeLoadResponse) => r.results[0]?.data ?? []

/** A measure: Basin may send a number as text. null: no value. */
function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const text = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v))

/** errorRate: 0 to 1. */
export type Traffic = { requests: number; errorRate: number | null; p95Ms: number | null }

/** By project slug; a project that answered no request isn't in it. */
export function readTraffic(r: CubeLoadResponse): Map<string, Traffic> {
  const out = new Map<string, Traffic>()
  for (const row of rowsOf(r)) {
    const slug = text(row['Spans.project'])
    const requests = num(row['Spans.requests'])
    const percent = num(row['Spans.errorPercent'])
    if (slug && requests) out.set(slug, { requests, errorRate: percent === null ? null : percent / 100, p95Ms: num(row['Spans.p95DurationMs']) })
  }
  return out
}

export type Hour = { at: number; requests: number; errors: number }

/** By project slug, the hours that had requests, in no order. */
export function readHourly(r: CubeLoadResponse): Map<string, Hour[]> {
  const out = new Map<string, Hour[]>()
  for (const row of rowsOf(r)) {
    const slug = text(row['Spans.project'])
    const at = toMs(row['Spans.ts'])
    if (!slug || !Number.isFinite(at)) continue
    out.set(slug, [...(out.get(slug) ?? []), { at, requests: num(row['Spans.requests']) ?? 0, errors: num(row['Spans.errorCount']) ?? 0 }])
  }
  return out
}

/** Every hour of a series, the empty ones as zeros. */
export function fillHours(hours: readonly Hour[], series: OverviewResponse['series']): Hour[] {
  const out = Array.from({ length: series.points }, (_, i): Hour => ({ at: series.from + i * series.stepMs, requests: 0, errors: 0 }))
  for (const h of hours) {
    const to = out[Math.floor((h.at - series.from) / series.stepMs)]
    if (!to) continue
    to.requests += h.requests
    to.errors += h.errors
  }
  return out
}

/** The bars in words. */
export function hoursText(hours: readonly Hour[], time: (ms: number) => string): string {
  const total = hours.reduce((n, h) => n + h.requests, 0)
  if (!total) return 'No requests in the last 24 hours'
  const errors = hours.reduce((n, h) => n + h.errors, 0)
  const peak = hours.reduce((a, h) => (h.requests > a.requests ? h : a))
  return `${formatCount(total)} requests by the hour, ${formatPercent(errors / total)} failed; the most, ${formatCount(peak.requests)}, in the hour from ${time(peak.at)}`
}

/** count: how many alike in that minute. */
export type Deploy = { project: string; service: string; env: string | null; version: string | null; failed: boolean; at: number; count: number }

/** Latest first. A row of no known project, or without a time, is left out. */
export function readDeploys(r: CubeLoadResponse): Deploy[] {
  return rowsOf(r)
    .flatMap((row) => {
      const project = text(row['Logs.project'])
      const at = toMs(row['Logs.ts'])
      if (!project || !Number.isFinite(at)) return []
      return [
        {
          project,
          service: text(row['Logs.service']) ?? '(none)',
          env: text(row['Logs.env']),
          version: text(row['Logs.serviceVersion']),
          failed: row['Logs.severity'] === 'ERROR',
          at,
          count: num(row['Logs.count']) ?? 1,
        },
      ]
    })
    .sort((a, b) => b.at - a.at)
}

export type DeployGroup = { project: string; service: string; deploys: Deploy[] }

/** The deploys of each service (of one project) together, in whichever environment: the service deployed last first, and
 *  its latest deploy first. */
export function groupDeploys(deploys: readonly Deploy[]): DeployGroup[] {
  const by = new Map<string, DeployGroup>()
  for (const d of [...deploys].sort((a, b) => b.at - a.at)) {
    const key = JSON.stringify([d.project, d.service])
    const g = by.get(key)
    if (g) g.deploys.push(d)
    else by.set(key, { project: d.project, service: d.service, deploys: [d] })
  }
  return [...by.values()]
}

/** A full commit id as its first 7 characters, as `houston deploy` words it. */
export const shortVersion = (v: string) => (/^[0-9a-f]{40}$/.test(v) ? v.slice(0, 7) : v)

// --- the answer ---

/** What the band's colour and each card's say: nothing is wrong, something is, or we don't know. */
export type HomeTone = 'ok' | 'problem' | 'unknown'
/** What the problem is, for the icon; monitors when it is both. null: none known. */
export type HomeCause = 'monitors' | 'issues' | null
export type HomeState = { tone: HomeTone; cause: HomeCause }
export type HomeStatus = HomeState & { text: string }

/** The one rule for what counts as a problem: a monitor firing or in error, or an issue that is new or regressed. With
 *  issues off, no problem seen isn't the same as none. The band's state is its projects' together. */
export function projectState({ monitors, issues }: Pick<OverviewProject, 'monitors' | 'issues'>, recording: boolean): HomeState {
  const cause = monitors.firing || monitors.error ? 'monitors' : issues.new || issues.regressed ? 'issues' : null
  return { tone: cause ? 'problem' : recording ? 'ok' : 'unknown', cause }
}

const some = (n: number, one: string, many = `${one}s`) => `${formatCount(n)} ${n === 1 ? one : many}`

/** Whether we have a problem. null: the overview is on its way; undefined: it couldn't be read. */
export function homeStatus(o: OverviewResponse | null | undefined): HomeStatus {
  if (o === null) return { tone: 'unknown', cause: null, text: 'Checking every project…' }
  if (o === undefined) return { tone: 'unknown', cause: null, text: 'Can’t tell: the checks couldn’t be read' }
  if (!o.projects.length) return { tone: 'unknown', cause: null, text: 'Nothing to watch yet: there are no projects' }
  const sum = (n: (p: OverviewProject) => number) => o.projects.reduce((a, p) => a + n(p), 0)
  const firing = sum((p) => p.monitors.firing)
  const error = sum((p) => p.monitors.error)
  const fresh = sum((p) => p.issues.new)
  const regressed = sum((p) => p.issues.regressed)
  const where = o.projects.filter((p) => p.issues.new || p.issues.regressed).length
  const failing = error ? `${some(error, 'monitor')} can’t be checked` : ''
  const issues =
    fresh || regressed
      ? `${fresh && regressed ? `${formatCount(fresh)} new and ${some(regressed, 'regressed issue')}` : fresh ? some(fresh, 'new issue') : some(regressed, 'regressed issue')} in ${some(where, 'project')}`
      : ''
  const states = o.projects.map((p) => projectState(p, o.recording))
  if (states.some((s) => s.tone === 'problem')) {
    const wrong = [firing ? `${some(firing, 'monitor')} firing` : '', issues, failing].filter(Boolean)
    return { tone: 'problem', cause: states.some((s) => s.cause === 'monitors') ? 'monitors' : 'issues', text: `Yes: ${wrong.join(', ')}` }
  }
  return states.every((s) => s.tone === 'ok')
    ? { tone: 'ok', cause: null, text: 'Not right now: nothing firing, no new or regressed issues' }
    : { tone: 'unknown', cause: null, text: 'Not that we can see: nothing firing, but issues are turned off' }
}

const GENERAL = ['Which services are slowest today?', 'Compare error rates across projects', 'What was deployed in the last 24 hours?', 'Which routes fail most often?']
const NAME_MAX = 80
const name = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > NAME_MAX ? `${one.slice(0, NAME_MAX)}…` : one
}

/**
 * Questions to start from, about what is wrong first. A question is an instruction to the model, so it names projects
 * and monitors only, which the team wrote: never an issue's title or anything else that arrived as telemetry.
 */
export function homeQuestions(o: OverviewResponse | null | undefined, max = 4): string[] {
  const firing = o?.attention.monitors.filter((m) => m.state === 'firing').sort((a, b) => Number(a.mutedUntil !== null) - Number(b.mutedUntil !== null)) ?? []
  const fresh = o?.projects.filter((p) => p.issues.new).sort((a, b) => b.issues.new - a.issues.new) ?? []
  return [
    ...firing.slice(0, 1).map((m) => `Why is ${name(m.name)} firing in ${name(m.project.name)}?`),
    ...fresh.slice(0, 1).map((p) => `What changed before the new errors in ${name(p.name)}?`),
    ...GENERAL,
  ].slice(0, max)
}

// --- the project cards ---

export type ProjectSign = { kind: 'firing' | 'error' | 'regressed' | 'new'; text: string }

/** What is wrong in a project, monitors first, as its icon has it; empty: nothing known. */
export function projectSigns({ monitors, issues }: Pick<OverviewProject, 'monitors' | 'issues'>): ProjectSign[] {
  return [
    ...(monitors.firing ? [{ kind: 'firing' as const, text: `${monitors.firing} firing` }] : []),
    ...(monitors.error ? [{ kind: 'error' as const, text: `${monitors.error} can’t be checked` }] : []),
    ...(issues.regressed ? [{ kind: 'regressed' as const, text: `${formatCount(issues.regressed)} regressed` }] : []),
    ...(issues.new ? [{ kind: 'new' as const, text: `${formatCount(issues.new)} new` }] : []),
  ]
}

/** Where a project's card leads, to the reason for its colour, and what the link says. `monitors`: the ones that need
 *  attention, of every project. */
export function projectLink(p: OverviewProject, recording: boolean, monitors: readonly Pick<OverviewMonitor, 'id' | 'project'>[]): { href: string; label: string } {
  const { tone, cause } = projectState(p, recording)
  const says = (what: string, opens: string) => `${p.name}: ${what}, open ${opens}`
  if (cause === 'monitors') {
    const { firing, error } = p.monitors
    const what = [firing && `${some(firing, 'monitor')} firing`, error && `${some(error, 'monitor')} can’t be checked`].filter(Boolean).join(', ')
    const only = firing + error === 1 ? monitors.find((m) => m.project.id === p.id) : undefined
    return only ? { href: monitorHref(only, p.slug), label: says(what, 'the monitor') } : { href: monitorsHref(p.slug), label: says(what, 'its monitors') }
  }
  if (cause === 'issues') {
    const what = [p.issues.regressed && some(p.issues.regressed, 'regressed issue'), p.issues.new && some(p.issues.new, 'new issue')].filter(Boolean).join(', ')
    return { href: issuesHref({ project: p.slug, range: { last: OVERVIEW_LAST } }), label: says(what, 'its issues') }
  }
  return { href: `/services?project=${encodeURIComponent(p.slug)}`, label: says(tone === 'ok' ? 'all quiet' : 'nothing firing', 'its services') }
}

const trouble = (p: OverviewProject) => (p.monitors.firing ? 2 : p.monitors.error || p.issues.new || p.issues.regressed ? 1 : 0)

/** The projects as Home lists them: the most in trouble first (a monitor firing, then a failing one or a new or regressed
 *  issue), then by name. Not by traffic, which arrives later and would move them. */
export const byTrouble = (projects: readonly OverviewProject[]): OverviewProject[] => [...projects].sort((a, b) => trouble(b) - trouble(a) || a.name.localeCompare(b.name))
