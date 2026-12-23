// Channel configs: validation, and what the API may show of them. A Slack webhook URL is a secret (anyone with it can
// post to the channel): it is write-only, and reads get a masked hint.
import { z } from 'zod'
import { isValidEmail, normalizeEmail } from '../auth-utils'
import type { Channel, ChannelConfig, ChannelUse } from './store'

export const MAX_ADDRESSES = 20
/** Incoming webhooks only: no other hosts, so a channel can't be pointed at an arbitrary URL. */
export const SLACK_URL_RE = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/

const email = z.object({ kind: z.literal('email'), to: z.array(z.string().max(254)).min(1).max(MAX_ADDRESSES) }).strict()
const slack = z.object({ kind: z.literal('slack'), url: z.string().max(500).optional() }).strict()
export const channelInputSchema = z.object({ name: z.string().trim().min(1).max(120), config: z.discriminatedUnion('kind', [email, slack]) }).strict()

/**
 * The config to store, or an error code. On update, a Slack channel without a url keeps its old one (the client
 * never had it).
 */
export function channelConfig(input: z.infer<typeof channelInputSchema>['config'], old?: ChannelConfig): ChannelConfig | 'invalid_address' | 'invalid_webhook' {
  if (input.kind === 'email') {
    const to = input.to.map((a) => a.trim()).filter(Boolean)
    if (!to.length || !to.every(isValidEmail)) return 'invalid_address'
    return { kind: 'email', to: [...new Set(to.map(normalizeEmail))] }
  }
  const url = input.url?.trim() || (old?.kind === 'slack' ? old.url : '')
  return SLACK_URL_RE.test(url) ? { kind: 'slack', url } : 'invalid_webhook'
}

/** For admins (the channel editor): addresses in full, the webhook as a hint. */
export function adminView(c: Channel & Partial<ChannelUse>) {
  const config = c.config.kind === 'email' ? { kind: 'email' as const, to: c.config.to } : { kind: 'slack' as const, hint: webhookHint(c.config.url) }
  return { id: c.id, name: c.name, config, monitors: c.monitors ?? 0, issueProjects: c.issueProjects ?? 0, createdAt: c.createdAt, updatedAt: c.updatedAt }
}

/** For everyone (the channel picker): name and kind, and how many addresses. */
export const publicView = (c: Channel) => ({ id: c.id, name: c.name, kind: c.config.kind, summary: c.config.kind === 'email' ? `${c.config.to.length} address${c.config.to.length === 1 ? '' : 'es'}` : 'Slack webhook' })

/** `hooks.slack.com/…/••••wxyz`: enough to tell two apart, nothing usable. */
export const webhookHint = (url: string) => `hooks.slack.com/…/••••${url.slice(-4)}`
