import { describe, expect, it } from 'vitest'
import { formatIssueNotices, oneLine } from './notify'
import type { NoticeIssue } from './store'

const ORIGIN = 'https://houston.example.com'
const project = { id: 'p1', round: 3, slug: 'demo', name: 'Demo', env: null }
const issue = (o: Partial<NoticeIssue> = {}): NoticeIssue => ({ id: 'a'.repeat(32), notice: 'new', title: 'Boom: cart <n> is empty', service: 'api', env: 'production', version: 'v2', culprit: 'total (cart.ts)', ...o })
const slackText = (m: ReturnType<typeof formatIssueNotices>) => (m.slack.blocks as { text: { text: string; verbatim: boolean } }[]).map((b) => b.text)

describe('formatIssueNotices', () => {
  it('names one issue, with where it is from and links', () => {
    const m = formatIssueNotices(project, { issues: [issue()], regressed: 0, new: 1 }, ORIGIN)
    expect(m.subject).toBe('[NEW] Boom: cart <n> is empty (Demo)')
    for (const body of [m.text, m.html, JSON.stringify(m.slack)]) {
      for (const s of ['api', 'production', 'v2', 'total (cart.ts)', `${ORIGIN}/issues/${'a'.repeat(32)}?project=demo`]) expect(body).toContain(s)
    }
    expect(m.text).not.toContain('more')
    expect(m.echo).toMatchObject({
      key: 'issues:p1:3',
      card: { icon: 'bug', source: { name: 'Demo' }, title: 'Boom: cart <n> is empty', url: `${ORIGIN}/issues/${'a'.repeat(32)}?project=demo`, status: { label: 'New' } },
    })
    expect(m.echo.urgent).toBeUndefined()
  })

  it('counts them all, regressions first, and links to the list for the rest', () => {
    const m = formatIssueNotices({ ...project, env: 'staging' }, { issues: [issue({ notice: 'regressed' }), issue()], regressed: 1, new: 1200 }, ORIGIN)
    expect(m.subject).toBe('[REGRESSED] Demo: 1 regressed and 1,200 new issues')
    const url = new URL(/and 1,199 more: (\S+)/.exec(m.text)![1])
    expect(url.pathname).toBe('/issues')
    expect(Object.fromEntries(url.searchParams)).toEqual({ project: 'demo', env: 'staging' })
  })

  it('leaves out what an issue doesn’t have', () => {
    const m = formatIssueNotices(project, { issues: [issue({ env: null, version: null, culprit: null })], regressed: 0, new: 1 }, ORIGIN)
    expect(m.text).not.toContain('null')
    expect(m.text).toMatch(/api · no environment\n/)
  })

  it('keeps hostile text inert everywhere', () => {
    const evil = 'x\r\nBcc: b@example.com\u2028<!channel> <@U123> <https://evil.example.com|click> <img src=x onerror=alert(1)>"\'&\u202e'
    const m = formatIssueNotices({ ...project, name: evil }, { issues: [issue({ title: evil, service: evil, env: evil, version: evil, culprit: evil })], regressed: 0, new: 1 }, ORIGIN)
    expect(m.subject).not.toMatch(/[\r\n\u2028\u202e]/)
    expect(m.html).not.toContain('<img')
    expect(m.html).not.toContain('<!channel')
    expect(m.html).not.toContain('"\'&')
    for (const t of slackText(m)) {
      expect(t.verbatim).toBe(true)
      // the only markup is houston's own links
      for (const [, target] of t.text.matchAll(/<([^|>]*)/g)) expect(target.startsWith(ORIGIN)).toBe(true)
      expect(t.text.split('\n').length).toBeLessThanOrEqual(2)
    }
    expect(m.slack.text).not.toMatch(/[<>]/)
    expect(m.text.split('\n').filter((l) => l.startsWith('Bcc'))).toEqual([])
  })

  it('stays within what Slack takes when every field is as long as it can be', () => {
    const long = '&'.repeat(5000)
    const m = formatIssueNotices({ id: 'p1', round: 3, slug: 'demo', name: long, env: '&'.repeat(200) }, { issues: Array.from({ length: 10 }, () => issue({ title: long, service: long, env: long, version: long, culprit: long })), regressed: 0, new: 5000 }, ORIGIN)
    expect(m.slack.blocks.length).toBeLessThanOrEqual(50)
    for (const t of slackText(m)) expect(t.text.length).toBeLessThanOrEqual(3000)
    expect(m.subject.length).toBeLessThan(300)
    // Echo refuses a card with more than this
    const { title, source, fields } = m.echo.card
    expect(Math.max(title!.length, source!.name.length, ...fields!.map((f) => f.value.length))).toBeLessThanOrEqual(200)
    expect(fields).toHaveLength(10)
  })
})

it('oneLine never cuts a character in half', () => expect(oneLine('ab😀', 3)).toBe('ab'))
