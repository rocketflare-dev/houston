// Issue alerts: each minute the cron sends one message per project and channel about the issues that are new or came
// back since the last (ingest marks them, store.ts), or clears the marks unsent when alerts are off or the settings
// leave them out. Formatting is pure. A message carries normalised titles, never an error's own message or stack, and
// all of it comes from whoever sends telemetry: every value is flattened, cut and escaped.
import { ANY_ENV } from '../../../shared/issues/api'
import { cut } from '../../../shared/issues/fingerprint'
import { issueHref, issuesHref } from '../../../shared/issues/view'
import { echoCard } from '../monitors/echo'
import { deliver, emailFrame, esc, LINK_STYLE, MUTED_STYLE, slackEsc, type Message } from '../monitors/notify'
import { issueChannels } from '../monitors/store'
import { claimNotices, clearNotices, pendingProjects, type NoticeIssue, type NoticeKind, type Notices, type PendingProject } from './store'

/** Issues named in a message; the rest are a number and a link. */
export const MAX_SHOWN = 10
/** Projects one run looks at; the rest wait for the next. */
export const MAX_PROJECTS = 50
/** Notices cleared per statement and per run: a full project's worth (MAX_ISSUES), two rows written each. */
export const CLEAR_BATCH = 500
export const CLEAR_MAX_BATCHES = 10

// --- the message ---

const HEAD: Record<NoticeKind, string> = { regressed: 'REGRESSED', new: 'NEW' }
const TITLE_MAX = 200
const CULPRIT_MAX = 120
const NAME_MAX = 60

/** One line of at most `max` characters: no line breaks, control characters or ones that reorder the text. */
export const oneLine = (s: string, max: number) => cut(s.replace(/[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim(), max)

const count = (n: number) => n.toLocaleString('en')

/** The one message about a project's notices: `n.issues` in order, then how many more. */
export function formatIssueNotices(project: Pick<PendingProject, 'id' | 'slug' | 'name' | 'env' | 'round'>, n: Notices, origin: string): Message {
  const name = oneLine(project.name, NAME_MAX)
  const total = n.regressed + n.new
  const more = total - n.issues.length
  const listUrl = origin + issuesHref({ project: project.slug, filters: { status: 'open', env: project.env ?? ANY_ENV } })
  const lines = n.issues.map((i) => ({ head: HEAD[i.notice], title: oneLine(i.title, TITLE_MAX), where: whereOf(i), url: origin + issueHref(i.id, { project: project.slug }) }))
  const what = [n.regressed && `${count(n.regressed)} regressed`, n.new && `${count(n.new)} new`].filter(Boolean).join(' and ')
  const summary = `${what} issue${total === 1 ? '' : 's'}`
  const subject = total === 1 ? `[${lines[0].head}] ${lines[0].title} (${name})` : `[${lines[0].head}] ${name}: ${summary}`
  const moreText = `and ${count(more)} more`

  const text = [`${name}: ${summary}`, '', ...lines.flatMap((l) => [`${l.head}: ${l.title}`, `  ${l.where}`, `  ${l.url}`, '']), more ? `${moreText}: ${listUrl}` : `Issues: ${listUrl}`, ''].join('\n')

  const link = (url: string, label: string) => `<a href="${esc(url)}" style="${LINK_STYLE}">${esc(label)}</a>`
  const html = emailFrame(
    esc(name),
    esc(summary),
    [
      ...lines.map((l) => `<tr><td style="font-size:13px;padding-bottom:10px"><span style="font-weight:600">${esc(l.head)}</span> ${link(l.url, l.title)}<br><span style="${MUTED_STYLE}">${esc(l.where)}</span></td></tr>`),
      `<tr><td style="font-size:13px">${more ? `${esc(moreText)}: ` : ''}${link(listUrl, 'Open the issues')}</td></tr>`,
    ].join('\n'),
  )

  // verbatim: Slack must not turn names and addresses in the text into links and mentions of its own
  const section = (t: string) => ({ type: 'section', text: { type: 'mrkdwn', text: t, verbatim: true } })
  const slack = {
    text: slackEsc(subject),
    // a block per issue: a block's text is at most 3,000 characters
    blocks: [
      section(`<${listUrl}|${slackEsc(name)}> · ${summary}`),
      ...lines.map((l) => section(`*${l.head}* <${l.url}|${slackEsc(l.title)}>\n${slackEsc(l.where)}`)),
      ...(more ? [section(`${moreText}: <${listUrl}|open the issues>`)] : []),
    ],
  }
  // titles are only words in a card's fields: Echo reads no marks or mentions there
  const status = n.regressed ? { label: 'Regressed', tone: 'bad' as const } : { label: 'New', tone: 'warning' as const }
  const base = { icon: 'bug' as const, source: name, status }
  const [first] = n.issues
  const echo = {
    key: `issues:${project.id}:${project.round}`,
    card:
      total === 1
        ? echoCard({ ...base, title: lines[0].title, url: lines[0].url, fields: issueFields(first) })
        : echoCard({
            ...base,
            title: summary,
            url: listUrl,
            fields: lines.map((l) => ({ name: l.head === HEAD.new ? 'New' : 'Regressed', value: l.title, url: l.url })),
            actions: [{ label: more ? moreText : 'Open the issues', url: listUrl }],
          }),
  }
  return { subject, text, html, slack, echo }
}

const issueFields = (i: NoticeIssue) => [
  { name: 'Service', value: oneLine(i.service, NAME_MAX), icon: 'server' as const },
  ...(i.env === null ? [] : [{ name: 'Environment', value: oneLine(i.env, NAME_MAX) }]),
  ...(i.version ? [{ name: 'Version', value: oneLine(i.version, NAME_MAX), icon: 'tag' as const }] : []),
  ...(i.culprit ? [{ name: 'In', value: oneLine(i.culprit, CULPRIT_MAX) }] : []),
]

const whereOf = (i: NoticeIssue) =>
  [oneLine(i.service, NAME_MAX), i.env === null ? 'no environment' : oneLine(i.env, NAME_MAX), i.version && oneLine(i.version, NAME_MAX), i.culprit && oneLine(i.culprit, CULPRIT_MAX)].filter(Boolean).join(' · ')

// --- the cron ---

export type NoticeSummary = { projects: number; messages: number; failed: number; cleared: number }

/**
 * One run. A project is claimed before anything is sent, so runs that overlap can't both send; a send that fails is
 * logged and not tried again. What was announced or excluded is cleared last: past the run's limit it waits for the
 * next one, which knows it by its round. One project's failure is its own.
 */
export async function sendIssueNotices(env: Env): Promise<NoticeSummary> {
  const s: NoticeSummary = { projects: 0, messages: 0, failed: 0, cleared: 0 }
  const origin = env.APP_URL.replace(/\/+$/, '')
  const sends: Promise<void>[] = []
  const done: PendingProject[] = []
  for (const p of await pendingProjects(env.DB, MAX_PROJECTS)) {
    s.projects++
    try {
      const channels = await issueChannels(env.DB, p.id) // before the claim: failing here loses nothing
      if (channels.length) {
        const n = await claimNotices(env.DB, p, MAX_SHOWN)
        if (!n) continue
        if (n.issues.length) {
          const msg = formatIssueNotices(p, n, origin)
          for (const c of channels)
            sends.push(
              deliver(env, c, msg, 'issue').then(
                () => void s.messages++,
                (e) => (s.failed++, console.error('issue notify', p.id, c.id, (e as Error).message)),
              ),
            )
        }
      }
      done.push(p)
    } catch (e) {
      s.failed++
      console.error('issue notices', p.id, e)
    }
  }
  try {
    let batches = CLEAR_MAX_BATCHES
    for (const p of done)
      while (batches-- > 0) {
        const n = await clearNotices(env.DB, p.id, p.round, CLEAR_BATCH)
        s.cleared += n
        if (n < CLEAR_BATCH) break
      }
  } catch (e) {
    s.failed++
    console.error('issue notices: clearing', e)
  }
  await Promise.all(sends)
  if (s.projects) console.log(`issue notices: ${JSON.stringify(s)}`)
  return s
}
