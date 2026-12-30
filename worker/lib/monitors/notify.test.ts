import { describe, expect, it } from 'vitest'
import type { GroupState, Transition } from '../../../shared/monitors'
import { parseState } from '../../../shared/query/url'
import { adminView, channelConfig, publicView, webhookHint } from './channels'
import { formatNotices, testMessage, windowText, type NoticeCtx } from './notify'

const W = { from: Date.UTC(2026, 10, 28, 11, 55), to: Date.UTC(2026, 10, 28, 12, 0) }
const HOOK = 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstwxyz'
type Groups = [string, GroupState | null][]
const g = (state: GroupState['state'], value: number | null, open = state !== 'resolved'): GroupState => ({ state, value, open, since: 0, notifiedAt: null, seenAt: 0 })
const ctx = (over: Partial<NoticeCtx['monitor']> = {}, groups: Groups = [['', g('firing', 0.034)]]): NoticeCtx => ({
  monitor: { id: 'm1', name: 'API errors', signal: 'logs', filters: [{ field: 'service', op: 'eq', value: 'api' }], agg: { fn: 'error_ratio' }, op: 'gt', threshold: 0.01, recovery: null, windowMs: 5 * 60_000, ...over },
  project: { slug: 'demo', name: 'Demo' },
  window: W,
  origin: 'https://houston.example.com',
  alert: { since: 7, groups: new Map(groups) },
})
const t = (notice: Transition['notice'], value: number | null, group = ''): Transition => ({ group, from: 'ok', to: notice === 'resolved' ? 'resolved' : 'firing', value, notice })

describe('formatNotices', () => {
  it('says what fired, the value against the threshold, and the window', () => {
    const m = formatNotices(ctx(), [t('firing', 0.034)])
    expect(m.subject).toBe('[FIRING] API errors: 3.4%')
    expect(m.text).toContain('error rate > 1% over 5m')
    expect(m.text).toContain('3.4% (threshold > 1%)')
    expect(m.text).toContain(windowText(W))
    expect(windowText(W)).toBe('2026-11-28 11:55–12:00 UTC')
  })

  it('links to the Explorer with the monitor’s query over the window, and to the monitor', () => {
    const m = formatNotices(ctx(), [t('firing', 0.034)])
    const url = /Explorer: (\S+)/.exec(m.text)![1]
    expect(url.startsWith('https://houston.example.com/explorer?')).toBe(true)
    const st = parseState(new URL(url).search)
    expect(st).toMatchObject({ project: 'demo', signal: 'logs', range: W, agg: { fn: 'error_ratio' }, filters: [{ field: 'service', op: 'eq', value: 'api' }] })
    expect(m.text).toContain('https://houston.example.com/monitors/m1?project=demo')
  })

  it('one message for several groups, the worst first; a single group links to its own events', () => {
    const c = ctx({ groupBy: 'http_route' })
    const m = formatNotices(c, [t('resolved', 0.001, '/b'), t('firing', 0.2, '/a')])
    expect(m.subject).toBe('[FIRING] API errors: 2 groups changed')
    expect(m.text.indexOf('FIRING http_route = /a')).toBeLessThan(m.text.indexOf('RESOLVED http_route = /b'))
    const single = formatNotices(c, [t('firing', 0.2, '/a')])
    expect(single.subject).toBe('[FIRING] API errors: 20% (http_route = /a)')
    const st = parseState(new URL(/Explorer: (\S+)/.exec(single.text)![1]).search)
    expect(st.filters).toContainEqual({ field: 'http_route', op: 'eq', value: '/a' })
  })

  it('names resolved, still-firing and no-data notices', () => {
    expect(formatNotices(ctx(), [t('resolved', 0.002)]).subject).toMatch(/^\[RESOLVED\]/)
    expect(formatNotices(ctx(), [t('renotify', 0.05)]).subject).toMatch(/^\[STILL FIRING\]/)
    expect(formatNotices(ctx(), [t('no_data', null)]).subject).toBe('[NO DATA] API errors: –')
  })

  it('escapes names in HTML and Slack', () => {
    const m = formatNotices(ctx({ name: '<b>&x' }), [t('firing', 0.5)])
    expect(m.html).toContain('&#60;b&#62;&#38;x')
    expect(m.html).not.toContain('<b>&x')
    const s = JSON.stringify(m.slack)
    expect(s).toContain('&lt;b&gt;&amp;x')
  })

  it('a compact Slack message: one section with the name, lines and links', () => {
    const m = formatNotices(ctx(), [t('firing', 0.034)])
    expect(m.slack.text).toBe(m.subject)
    expect(m.slack.blocks).toHaveLength(1)
    const text = (m.slack.blocks[0] as { text: { text: string } }).text.text
    expect(text).toContain('<https://houston.example.com/monitors/m1?project=demo|API errors>')
    expect(text).toContain('*FIRING* 3.4%')
    expect(text).toContain('|Explorer>')
  })

  it('one card in Echo for the alert, with every open group, and what changed after it', () => {
    const c = ctx({ groupBy: 'http_route' }, [['/a', g('firing', 0.2)], ['/b', g('resolved', 0.001)], ['/c', g('firing', 0.5)], ['/d', null]])
    const { echo } = formatNotices(c, [t('firing', 0.5, '/c')])
    expect(echo.key).toBe('monitor:m1:7')
    expect(echo.urgent).toBe(true)
    expect(echo.card).toMatchObject({ source: { name: 'Demo' }, title: 'API errors', url: 'https://houston.example.com/monitors/m1?project=demo', status: { label: 'Firing', tone: 'bad' } })
    expect(echo.card.fields!.map((f) => [f.name, f.value])).toEqual([['/c', '50%'], ['/a', '20%'], ['Threshold', '> 1%'], ['Window', '5m']])
    expect(echo.then).toMatchObject({ inThread: false, card: { status: { label: 'Firing' } } })
    expect(echo.then!.card.fields!.map((f) => f.name)).toEqual(['/c', 'Threshold', 'Window'])
  })

  it('in Echo a reminder interrupts nobody, and the end of the alert is said in its thread', () => {
    const still = formatNotices(ctx(), [t('renotify', 0.05)]).echo
    expect(still.urgent).toBeUndefined()
    expect(still.then).toMatchObject({ inThread: false, card: { status: { label: 'Still firing' } } })
    const over = formatNotices(ctx({}, [['', g('resolved', 0.002)]]), [t('resolved', 0.002)]).echo
    expect(over.card).toMatchObject({ icon: 'check', status: { label: 'Resolved', tone: 'good' } })
    expect(over.then!.inThread).toBe(true)
    // one group is over, another is not: the card stays Firing
    const part = formatNotices(ctx({ groupBy: 'http_route' }, [['/a', g('firing', 0.2)], ['/b', g('resolved', 0.001)]]), [t('resolved', 0.001, '/b')]).echo
    expect(part.card.status!.label).toBe('Firing')
    expect(part.then).toMatchObject({ inThread: true, card: { status: { label: 'Resolved' } } })
  })

  it('keeps a card within what Echo takes, whatever the names and however long the query', () => {
    const long = '<@channel>\n' + 'x'.repeat(3000)
    const c = ctx({ name: long, groupBy: 'http_route', search: long }, Array.from({ length: 20 }, (_, i) => [`${i}${long}`, g('firing', i)]))
    const { card } = formatNotices(c, [t('firing', 1, `1${long}`)]).echo
    expect(card.title!.length).toBeLessThanOrEqual(200)
    expect(card.title).not.toContain('\n')
    expect(card.fields).toHaveLength(10)
    expect(card.fields!.every((f) => f.name.length <= 80 && !f.url)).toBe(true)
    expect(card.fields![7]).toEqual({ name: 'and', value: '13 more' })
    expect(card.actions ?? []).toEqual([])
  })

  it('the channel test message names the channel', () => {
    expect(testMessage({ name: 'Ops' }, 'http://localhost:5299').subject).toContain('Ops')
  })
})

describe('channels', () => {
  it('validates addresses and lower-cases them', async () => {
    expect(await channelConfig({ kind: 'email', to: [' A@Example.com', 'a@example.com', 'b@example.com'] })).toEqual({ kind: 'email', to: ['a@example.com', 'b@example.com'] })
    expect(await channelConfig({ kind: 'email', to: ['nope'] })).toBe('invalid_address')
  })

  it('takes Slack incoming webhooks only, and keeps the old one when none is sent', async () => {
    expect(await channelConfig({ kind: 'slack', url: HOOK })).toEqual({ kind: 'slack', url: HOOK })
    expect(await channelConfig({ kind: 'slack', url: 'https://example.com/hook' })).toBe('invalid_webhook')
    expect(await channelConfig({ kind: 'slack', url: 'http://hooks.slack.com/services/a/b/c' })).toBe('invalid_webhook')
    expect(await channelConfig({ kind: 'slack' })).toBe('invalid_webhook')
    expect(await channelConfig({ kind: 'slack' }, { kind: 'slack', url: HOOK })).toEqual({ kind: 'slack', url: HOOK })
  })

  it('never shows a webhook', () => {
    const ch = { id: 'c1', name: 'Ops', config: { kind: 'slack' as const, url: HOOK }, createdAt: 0, updatedAt: 0 }
    expect(JSON.stringify(adminView(ch))).not.toContain('abcdefghijklmnop')
    expect(JSON.stringify(publicView(ch))).not.toContain('hooks.slack.com/services')
    expect(webhookHint(HOOK)).toBe('hooks.slack.com/…/••••wxyz')
  })

  it('shows addresses to admins only', () => {
    const ch = { id: 'c1', name: 'Ops', config: { kind: 'email' as const, to: ['a@example.com', 'b@example.com'] }, createdAt: 0, updatedAt: 0 }
    expect(adminView(ch).config).toEqual({ kind: 'email', to: ['a@example.com', 'b@example.com'] })
    expect(JSON.stringify(publicView(ch))).not.toContain('@')
    expect(publicView(ch).summary).toBe('2 addresses')
  })
})
