// Echo, the team chat: a channel is an app of its own there, posted to with that app's key. What it is sent is a card
// under a key, and posting the key again changes the card, so an alert is one card from firing to resolved.
import { card, createEcho, EchoError, type Card, type CardBuilder } from '@rocketflare/echo'
import { cut } from '../../../shared/issues/fingerprint'

/** `key`: the app's own, a secret. Without a channel id, the app's only channel. */
export type EchoConfig = { kind: 'echo'; url: string; key: string; channelId: string; channelName: string }

/**
 * `card` under `key`: made, or changed where it is already there. Changing one is quiet, so `then` follows what was
 * there, never a card just made: in its thread, or as a message of its own.
 */
export type EchoMessage = { key: string; card: Card; urgent?: boolean; then?: { card: Card; inThread: boolean } }

// Echo refuses a card past its limits, and a refused card is an alert nobody sees: everything is cut to fit.
const TITLE_MAX = 200
const NAME_MAX = 80
const VALUE_MAX = 200
const URL_MAX = 1000
export const FIELDS_MAX = 10

/** One line, never empty. */
const line = (s: string, max: number) => cut(s.replace(/[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim(), max).trim() || '–'
/** Echo links to https only: none in dev. A long query's link is left out. */
const link = (url: string | undefined) => (url?.startsWith('https://') && url.length <= URL_MAX ? url : undefined)

type Parts = {
  icon: Card['icon']
  source: string
  title: string
  url: string
  status: Card['status']
  fields?: { name: string; value: string; url?: string; icon?: Card['icon'] }[]
  actions?: { label: string; url: string }[]
}

/** A card within Echo's limits. Nothing in it is read for marks or mentions: names and titles come from telemetry. */
export function echoCard(p: Parts): Card {
  let c: CardBuilder = card(line(p.title, TITLE_MAX)).source(line(p.source, NAME_MAX))
  if (p.icon) c = c.icon(p.icon)
  const url = link(p.url)
  if (url) c = c.link(url)
  if (p.status) c = c.status(line(p.status.label, 40), p.status.tone)
  for (const f of (p.fields ?? []).slice(0, FIELDS_MAX)) c = c.field(line(f.name, NAME_MAX), line(f.value, VALUE_MAX), { url: link(f.url), icon: f.icon })
  for (const a of p.actions ?? []) {
    const to = link(a.url)
    if (to) c = c.open(a.label, to)
  }
  return c.toJSON()
}

/** What went wrong, in our words: what the address answered is never repeated, since anyone may have typed it. */
export function echoFailure(e: unknown): string {
  if (!(e instanceof EchoError)) return 'Echo: the message could not be sent'
  if (e.status === 401) return 'Echo 401: the app’s key was refused'
  if (e.code === 'channel_refused') return 'Echo 403: the app may not post to that channel'
  return e.status ? `Echo ${e.status}` : `Echo: ${e.code === 'timeout' ? 'no answer in time' : 'could not be reached'}`
}

/** Throws `echoFailure`'s words. */
export async function sendToEcho(c: EchoConfig, m: EchoMessage): Promise<void> {
  try {
    const echo = createEcho({ url: c.url, key: c.key })
    const urgent = m.urgent && { urgent: true }
    const { created } = await echo.post({ channel: c.channelId, key: m.key, card: m.card, ...urgent })
    if (created || !m.then) return
    await echo.post({ channel: c.channelId, key: `${m.key}:${crypto.randomUUID()}`, card: m.then.card, ...(m.then.inThread ? { threadKey: m.key } : urgent) })
  } catch (e) {
    throw new Error(echoFailure(e))
  }
}

/** Echo's own address, or null: https at a public name (http on this machine in dev), and nothing after it. */
export function echoAddress(input: string, dev: boolean): string | null {
  let u: URL
  try {
    u = new URL(input)
  } catch {
    return null
  }
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/') return null
  if (dev && u.protocol === 'http:' && u.hostname === 'localhost') return u.origin
  const host = u.hostname.replace(/\.$/, '')
  // a name with a dot and a last part of letters: no address by number, however it is written
  const named = /^([a-z0-9-]+\.)+([a-z][a-z0-9-]*)$/.test(host) && !/\.(local|localhost|internal|intranet|lan|home|corp|arpa|test|invalid)$/.test(host)
  return u.protocol === 'https:' && !u.port && named ? u.origin : null
}

export type EchoProblem = 'echo_refused' | 'echo_unreachable' | 'echo_channel_needed' | 'echo_channel_unknown'

/** Asks Echo who the key is, and finds the channel by id or name (none given: the app's only one). */
export async function checkEcho(url: string, key: string, channel: string): Promise<EchoConfig | EchoProblem> {
  try {
    const { channels } = await createEcho({ url, key }).me()
    const found = channel ? channels.find((c) => c.id === channel || c.name === channel) : channels.length === 1 ? channels[0] : undefined
    if (!found) return channel ? 'echo_channel_unknown' : 'echo_channel_needed'
    return { kind: 'echo', url, key, channelId: String(found.id), channelName: line(String(found.name), 100) }
  } catch (e) {
    return e instanceof EchoError && (e.status === 401 || e.code === 'bad_key') ? 'echo_refused' : 'echo_unreachable'
  }
}
