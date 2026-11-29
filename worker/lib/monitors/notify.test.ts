import { describe, expect, it } from 'vitest'
import type { Transition } from '../../../shared/monitors'
import { parseState } from '../../../shared/query/url'
import { adminView, channelConfig, publicView, webhookHint } from './channels'
import { formatNotices, testMessage, windowText, type NoticeCtx } from './notify'

const W = { from: Date.UTC(2026, 10, 28, 11, 55), to: Date.UTC(2026, 10, 28, 12, 0) }
const HOOK = 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstwxyz'
const ctx = (over: Partial<NoticeCtx['monitor']> = {}): NoticeCtx => ({
  monitor: { id: 'm1', name: 'API errors', signal: 'logs', filters: [{ field: 'service', op: 'eq', value: 'api' }], agg: { fn: 'error_ratio' }, op: 'gt', threshold: 0.01, recovery: null, windowMs: 5 * 60_000, ...over },
  project: { slug: 'demo', name: 'Demo' },
  window: W,
  origin: 'https://houston.example.com',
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

  it('the channel test message names the channel', () => {
    expect(testMessage({ name: 'Ops' }, 'http://localhost:5299').subject).toContain('Ops')
  })
})

describe('channels', () => {
  it('validates addresses and lower-cases them', () => {
    expect(channelConfig({ kind: 'email', to: [' A@Example.com', 'a@example.com', 'b@example.com'] })).toEqual({ kind: 'email', to: ['a@example.com', 'b@example.com'] })
    expect(channelConfig({ kind: 'email', to: ['nope'] })).toBe('invalid_address')
  })

  it('takes Slack incoming webhooks only, and keeps the old one when none is sent', () => {
    expect(channelConfig({ kind: 'slack', url: HOOK })).toEqual({ kind: 'slack', url: HOOK })
    expect(channelConfig({ kind: 'slack', url: 'https://example.com/hook' })).toBe('invalid_webhook')
    expect(channelConfig({ kind: 'slack', url: 'http://hooks.slack.com/services/a/b/c' })).toBe('invalid_webhook')
    expect(channelConfig({ kind: 'slack' })).toBe('invalid_webhook')
    expect(channelConfig({ kind: 'slack' }, { kind: 'slack', url: HOOK })).toEqual({ kind: 'slack', url: HOOK })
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
