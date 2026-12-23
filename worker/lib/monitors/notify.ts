// Alert messages (email and Slack) and sending them; issue alerts (../issues/notify.ts) use the same frame and sender. Formatting is pure; a message carries the monitor's name, state,
// value against threshold, window and links, never a secret (no webhook URLs, no keys).
import { conditionText, explorerPath, formatValue, COMPARISON_LABEL, type MonitorSpec, type NoticeKind, type Transition } from '../../../shared/monitors'
import { sendEmail, type Email } from '../../email'
import { isDevMode } from '../auth-utils'
import type { Channel } from './store'

export type NoticeCtx = {
  monitor: Pick<MonitorSpec, 'name' | 'signal' | 'filters' | 'search' | 'agg' | 'groupBy' | 'op' | 'threshold' | 'recovery' | 'windowMs'> & { id: string }
  project: { slug: string; name: string }
  window: { from: number; to: number }
  /** Public origin for links (APP_URL). */
  origin: string
}

export type Message = { subject: string; text: string; html: string; slack: { text: string; blocks: unknown[] } }

const HEAD: Record<NoticeKind, string> = { firing: 'FIRING', renotify: 'STILL FIRING', resolved: 'RESOLVED', no_data: 'NO DATA' }
/** Most important first: one message can carry several groups' notices. */
const ORDER: NoticeKind[] = ['firing', 'renotify', 'no_data', 'resolved']

const pad = (n: number) => String(n).padStart(2, '0')
const hm = (ms: number) => {
  const d = new Date(ms)
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}
/** `2026-11-28 11:55–12:00 UTC` */
export const windowText = (w: { from: number; to: number }) => `${new Date(w.from).toISOString().slice(0, 10)} ${hm(w.from)}–${hm(w.to)} UTC`

export const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
/** Slack mrkdwn: only these three are special. */
export const slackEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export const LINK_STYLE = 'color:#2e6fb0'
export const MUTED_STYLE = 'font-size:12px;color:#4c6984'

/** An alert email: a title, a muted line under it, then `rows` (whole `<tr>`s). All of it is HTML, already escaped. */
export const emailFrame = (title: string, sub: string, rows: string) => `<!doctype html>
<html lang="en"><body style="margin:0;padding:24px;background:#f2fafe;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#17304a">
<table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #d3e6f2;border-radius:4px;padding:20px">
<tr><td style="font-size:15px;font-weight:600;padding-bottom:4px">${title}</td></tr>
<tr><td style="${MUTED_STYLE};padding-bottom:12px">${sub}</td></tr>
${rows}
</table></body></html>`

/** One message for the notices of one evaluation (one per group that changed). */
export function formatNotices(ctx: NoticeCtx, notices: Transition[]): Message {
  const m = ctx.monitor
  const sorted = [...notices].sort((a, b) => ORDER.indexOf(a.notice!) - ORDER.indexOf(b.notice!) || a.group.localeCompare(b.group))
  const top = sorted[0].notice!
  const monitorUrl = `${ctx.origin}/monitors/${encodeURIComponent(m.id)}?project=${encodeURIComponent(ctx.project.slug)}`
  const explorer = (group?: string) => ctx.origin + explorerPath(m, ctx.window, ctx.project.slug, m.groupBy ? group : undefined)
  const groupName = (g: string) => (m.groupBy ? `${m.groupBy} = ${g === '' ? '(none)' : g}` : '')
  const val = (v: number | null) => formatValue(m.agg, v)
  const limit = `${COMPARISON_LABEL[m.op]} ${val(m.threshold)}`
  const line = (t: Transition) => `${HEAD[t.notice!]}${m.groupBy ? ` ${groupName(t.group)}` : ''}: ${val(t.value)} (threshold ${limit})`

  const one = sorted.length === 1
  const subject = one ? `[${HEAD[top]}] ${m.name}: ${val(sorted[0].value)}${m.groupBy ? ` (${groupName(sorted[0].group)})` : ''}` : `[${HEAD[top]}] ${m.name}: ${sorted.length} groups changed`
  const condition = conditionText(m)
  const text = [
    `${m.name} (${ctx.project.name})`,
    condition,
    '',
    ...sorted.map(line),
    '',
    `Window: ${windowText(ctx.window)}`,
    `Explorer: ${explorer(one ? sorted[0].group : undefined)}`,
    `Monitor: ${monitorUrl}`,
    '',
  ].join('\n')

  const rows = sorted
    .map((t) => `<tr><td style="padding:2px 12px 2px 0;font-weight:600">${esc(HEAD[t.notice!])}</td>${m.groupBy ? `<td style="padding:2px 12px 2px 0;font-family:monospace">${esc(t.group === '' ? '(none)' : t.group)}</td>` : ''}<td style="padding:2px 0;font-family:monospace">${esc(val(t.value))}</td></tr>`)
    .join('')
  const html = emailFrame(
    esc(m.name),
    `${esc(ctx.project.name)} · ${esc(condition)}`,
    `<tr><td style="padding-bottom:12px"><table role="presentation" cellpadding="0" cellspacing="0" style="font-size:13px">${rows}</table></td></tr>
<tr><td style="${MUTED_STYLE};padding-bottom:16px">Threshold ${esc(limit)} · window ${esc(windowText(ctx.window))}</td></tr>
<tr><td style="font-size:13px"><a href="${esc(explorer(one ? sorted[0].group : undefined))}" style="${LINK_STYLE}">Open in Explorer</a> · <a href="${esc(monitorUrl)}" style="${LINK_STYLE}">Monitor</a></td></tr>`,
  )

  const slackLines = sorted.slice(0, 20).map((t) => `*${HEAD[t.notice!]}*${m.groupBy ? ` \`${slackEsc(t.group === '' ? '(none)' : t.group)}\`` : ''} ${slackEsc(val(t.value))}`)
  if (sorted.length > 20) slackLines.push(`…and ${sorted.length - 20} more`)
  const slack = {
    text: subject,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `<${monitorUrl}|${slackEsc(m.name)}> · ${slackEsc(ctx.project.name)}\n${slackLines.join('\n')}\n${slackEsc(condition)} · ${slackEsc(windowText(ctx.window))} · <${explorer(one ? sorted[0].group : undefined)}|Explorer>`,
        },
      },
    ],
  }
  return { subject, text, html, slack }
}

/** What a channel's "send test" sends. */
export function testMessage(channel: Pick<Channel, 'name'>, origin: string): Message {
  const subject = `Test from houston: ${channel.name}`
  const text = `This is a test notification for the channel "${channel.name}". Monitors and issue alerts that use it will be sent here.\n\n${origin}/monitors\n`
  const html = `<!doctype html><html lang="en"><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#17304a;padding:24px"><p>${esc(text.split('\n')[0])}</p><p><a href="${esc(origin)}/monitors" style="color:#2e6fb0">Monitors</a></p></body></html>`
  return { subject, text, html, slack: { text: subject, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `${slackEsc(text.split('\n')[0])} <${origin}/monitors|Monitors>` } }] } }
}

export const SLACK_TIMEOUT_MS = 10_000

/** Sends to one channel. Throws on failure. Without a Resend key, dev logs the email (like sign-in links) and
 * production fails: nothing was sent. `what` names the message in that log. */
export async function deliver(env: Env, channel: Channel, msg: Message, what = 'monitor'): Promise<'sent' | 'logged'> {
  if (channel.config.kind === 'email') {
    const email: Email = { to: channel.config.to, subject: msg.subject, html: msg.html, text: msg.text }
    if (!env.RESEND_API_KEY) {
      if (!isDevMode(env.APP_URL)) throw new Error('email_disabled: RESEND_API_KEY is not set, nothing was sent')
      console.log(`[dev] ${what} email to ${channel.config.to.join(', ')}: ${msg.subject}\n${msg.text}`)
      return 'logged'
    }
    await sendEmail(env, email)
    return 'sent'
  }
  const res = await fetch(channel.config.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg.slack), signal: AbortSignal.timeout(SLACK_TIMEOUT_MS) })
  // the body is Slack's short error code (no_service, invalid_payload); never echo the URL
  if (!res.ok) throw new Error(`Slack ${res.status}: ${(await res.text().catch(() => '')).slice(0, 100)}`)
  return 'sent'
}
