// Channel configs: validation, and what the API may show of them. A Slack webhook URL and an Echo app's key are secrets
// (anyone with one can post to the channel): they are write-only, and reads get a masked hint.
import { z } from 'zod'
import { isValidEmail, normalizeEmail } from '../auth-utils'
import { checkEcho, echoAddress, type EchoProblem } from './echo'
import type { Channel, ChannelConfig, ChannelUse } from './store'

export const MAX_ADDRESSES = 20
/** Incoming webhooks only: no other hosts, so a channel can't be pointed at an arbitrary URL. */
export const SLACK_URL_RE = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/

const email = z.object({ kind: z.literal('email'), to: z.array(z.string().max(254)).min(1).max(MAX_ADDRESSES) }).strict()
const slack = z.object({ kind: z.literal('slack'), url: z.string().max(500).optional() }).strict()
const echo = z.object({ kind: z.literal('echo'), url: z.string().max(500).optional(), key: z.string().max(500).optional(), channel: z.string().max(200).optional() }).strict()
export const channelInputSchema = z.object({ name: z.string().trim().min(1).max(120), config: z.discriminatedUnion('kind', [email, slack, echo]) }).strict()

export type ChannelProblem = 'invalid_address' | 'invalid_webhook' | 'invalid_echo_url' | 'echo_key_needed' | EchoProblem

/**
 * The config to store, or an error code. On update, a Slack channel without a url and an Echo one without a key keep
 * their old one (the client never had it). A new or changed Echo channel is checked with Echo itself.
 */
export async function channelConfig(input: z.infer<typeof channelInputSchema>['config'], old?: ChannelConfig, dev = false): Promise<ChannelConfig | ChannelProblem> {
  if (input.kind === 'echo') return echoConfig(input, old?.kind === 'echo' ? old : undefined, dev)
  if (input.kind === 'email') {
    const to = input.to.map((a) => a.trim()).filter(Boolean)
    if (!to.length || !to.every(isValidEmail)) return 'invalid_address'
    return { kind: 'email', to: [...new Set(to.map(normalizeEmail))] }
  }
  const url = input.url?.trim() || (old?.kind === 'slack' ? old.url : '')
  return SLACK_URL_RE.test(url) ? { kind: 'slack', url } : 'invalid_webhook'
}

async function echoConfig(input: z.infer<typeof echo>, old: Extract<ChannelConfig, { kind: 'echo' }> | undefined, dev: boolean): Promise<ChannelConfig | ChannelProblem> {
  const url = input.url?.trim() ? echoAddress(input.url.trim(), dev) : (old?.url ?? null)
  if (!url) return 'invalid_echo_url'
  // a key is only ever sent to the address it was given for
  const key = input.key?.trim() || (old?.url === url ? old.key : '')
  if (!key) return 'echo_key_needed'
  const channel = input.channel === undefined ? (old?.channelId ?? '') : input.channel.trim().replace(/^#/, '')
  // unchanged: a rename must work while Echo is down
  if (old && old.url === url && old.key === key && (channel === old.channelId || channel === old.channelName)) return old
  return checkEcho(url, key, channel)
}

/** For admins (the channel editor): addresses in full, the webhook or key as a hint. */
export function adminView(c: Channel & Partial<ChannelUse>) {
  const config = shown(c.config)
  return { id: c.id, name: c.name, config, monitors: c.monitors ?? 0, issueProjects: c.issueProjects ?? 0, createdAt: c.createdAt, updatedAt: c.updatedAt }
}

function shown(c: ChannelConfig) {
  if (c.kind === 'email') return { kind: c.kind, to: c.to }
  if (c.kind === 'slack') return { kind: c.kind, hint: webhookHint(c.url) }
  return { kind: c.kind, url: c.url, channel: c.channelName, hint: `••••${c.key.slice(-4)}` }
}

const SUMMARY = { slack: 'Slack webhook', echo: 'Echo' }

/** For everyone (the channel picker): name and kind, and how many addresses. */
export const publicView = (c: Channel) => ({ id: c.id, name: c.name, kind: c.config.kind, summary: c.config.kind === 'email' ? `${c.config.to.length} address${c.config.to.length === 1 ? '' : 'es'}` : SUMMARY[c.config.kind] })

/** `hooks.slack.com/…/••••wxyz`: enough to tell two apart, nothing usable. */
export const webhookHint = (url: string) => `hooks.slack.com/…/••••${url.slice(-4)}`
