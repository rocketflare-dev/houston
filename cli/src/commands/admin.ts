// projects, keys (admin), users (admin), channels (list for everyone; writes admin).
import chalk from 'chalk'
import type { Command } from 'commander'
import type { AdminUser, ApiKey, NewApiKey, Project, ProjectRef } from '../../../shared/types.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { keyToGithub, type SecretOptions } from '../github.ts'
import { day, fields, table } from '../output.ts'

const enc = encodeURIComponent

async function listProjects(ctx: Ctx, o: { all?: boolean }) {
  const api = ctx.api()
  if (o.all) {
    const r = await api.request<{ projects: Project[] }>('GET', '/api/admin/projects')
    ctx.print(r, () => table(r.projects, [
      { header: 'SLUG', value: (p) => p.slug + (p.slug === ctx.cfg.project ? ' *' : '') },
      { header: 'NAME', value: (p) => p.name },
      { header: 'ID', value: (p) => p.id },
      { header: 'CREATED', value: (p) => day(p.createdAt) },
    ]))
    return
  }
  const r = await api.request<{ projects: ProjectRef[] }>('GET', '/api/projects')
  ctx.print(r, () => table(r.projects, [
    { header: 'SLUG', value: (p) => p.slug + (p.slug === ctx.cfg.project ? ' *' : '') },
    { header: 'NAME', value: (p) => p.name },
    { header: 'ID', value: (p) => p.id },
  ], 'No projects (an admin creates them: `houston projects create <name>`).'))
}

/** A user by id or email (the list is small). */
async function userRef(ctx: Ctx, ref: string): Promise<AdminUser> {
  const { users } = await ctx.api().request<{ users: AdminUser[] }>('GET', '/api/admin/users')
  const u = users.find((x) => x.id === ref || x.email === ref.trim().toLowerCase())
  if (!u) throw new CliError(`No user ${ref}.`, { exitCode: EXIT.notFound, hint: 'See `houston users list`.' })
  return u
}

const userTable = (users: AdminUser[]) =>
  table(users, [
    { header: 'EMAIL', value: (u) => u.email },
    { header: 'ROLE', value: (u) => (u.isAdmin ? 'admin' : 'member') },
    { header: 'STATUS', value: (u) => (u.disabledAt ? 'disabled' : 'active'), style: (s, u) => (u.disabledAt ? chalk.dim(s) : s) },
    { header: 'LAST SEEN', value: (u) => day(u.lastSeenAt) },
    { header: 'ID', value: (u) => u.id },
  ])

type Channel = { id: string; name: string; kind: 'email' | 'slack' | 'echo'; summary?: string; config?: { kind: 'email'; to: string[] } | { kind: 'slack'; hint: string } | { kind: 'echo'; url: string; channel: string; hint: string }; monitors?: number; issueProjects?: number }

const sendsTo = (c: NonNullable<Channel['config']>) => (c.kind === 'email' ? c.to.join(', ') : c.kind === 'slack' ? c.hint : `${c.url} #${c.channel} ${c.hint}`)

/** The channel body from flags (whole: PUT replaces), keeping what isn't given from `old`. */
type ChannelFlags = { name?: string; email?: string; slack?: string; echo?: string; echoKey?: string; echoChannel?: string }
function channelBody(o: ChannelFlags, old?: Channel) {
  const name = o.name ?? old?.name
  if (!name) throw new CliError('--name is required.', { exitCode: EXIT.invalid })
  const echo = o.echo || o.echoKey || o.echoChannel !== undefined
  if ([o.email, o.slack, echo].filter(Boolean).length > 1) throw new CliError('A channel is one of --email, --slack and --echo.', { exitCode: EXIT.invalid })
  if (o.email) return { name, config: { kind: 'email', to: o.email.split(',').map((s) => s.trim()).filter(Boolean) } }
  if (o.slack) return { name, config: { kind: 'slack', url: o.slack } }
  if (echo) {
    if (!o.echo && old?.kind !== 'echo') throw new CliError('Give Echo’s address: --echo https://echo.example.com', { exitCode: EXIT.invalid })
    // what isn't given, the server keeps
    return { name, config: { kind: 'echo', ...(o.echo && { url: o.echo }), ...(o.echoKey && { key: o.echoKey }), ...(o.echoChannel !== undefined && { channel: o.echoChannel }) } }
  }
  if (old?.config?.kind === 'email') return { name, config: old.config }
  if (old?.kind === 'slack') return { name, config: { kind: 'slack' } } // no url: the server keeps the webhook
  if (old?.kind === 'echo') return { name, config: { kind: 'echo' } } // likewise its address, key and channel
  throw new CliError('Give --email a@x.com,b@x.com, --slack https://hooks.slack.com/services/… or --echo https://echo.example.com --echo-key <key>', { exitCode: EXIT.invalid })
}

export function registerAdmin(program: Command) {
  const projects = program.command('projects').description('projects (everyone lists; admins create and rename)')
  projects.command('list').description('list projects (* = the default)').option('--all', 'admin view: with created dates').action(act((ctx, o: { all?: boolean }) => listProjects(ctx, o)))
  projects
    .command('create <name>')
    .description('create a project (admin)')
    .option('--slug <slug>', 'URL slug (default: from the name)')
    .action(
      act(async (ctx, name: string, o: { slug?: string }) => {
        const r = await ctx.api().request<{ project: Project }>('POST', '/api/admin/projects', { body: { name, ...(o.slug && { slug: o.slug }) } })
        ctx.print(r, () => `Created ${r.project.name} (${r.project.slug}). Next: \`houston keys create <name> --project ${r.project.slug}\` for an ingest key.`)
      }),
    )
  projects
    .command('rename <project> <name>')
    .description('rename a project, by slug or id (admin)')
    .action(
      act(async (ctx, ref: string, name: string) => {
        const r = await ctx.api().request<{ project: Project }>('PATCH', `/api/admin/projects/${enc(ref)}`, { body: { name } })
        ctx.print(r, () => `Renamed to ${r.project.name}.`)
      }),
    )
  projects
    .command('use <slug>')
    .description('make a project the default for this profile (checked on the server)')
    .action(
      act(async (ctx, slug: string) => {
        const { projects: list } = await ctx.api().request<{ projects: ProjectRef[] }>('GET', '/api/projects')
        const p = list.find((x) => x.slug === slug || x.id === slug)
        if (!p) throw new CliError(`No project ${slug}.`, { exitCode: EXIT.notFound, hint: 'See `houston projects list`.' })
        if (!ctx.config.profiles[ctx.cfg.profileName]) throw new CliError('Sign in first: `houston login`.', { exitCode: EXIT.auth })
        await ctx.save((c) => void (c.profiles[ctx.cfg.profileName].project = p.slug))
        ctx.print({ project: p }, () => `Default project: ${p.slug} (${p.name}).`)
      }),
    )

  const keys = program.command('keys').description('ingest API keys (admin)')
  keys
    .command('list')
    .description('list the project’s keys (prefixes only)')
    .action(
      act(async (ctx) => {
        const r = await ctx.api().request<{ project: Project; keys: ApiKey[] }>('GET', `/api/admin/projects/${enc(ctx.project())}`)
        ctx.print(r, () => table(r.keys, [
          { header: 'ID', value: (k) => k.id },
          { header: 'NAME', value: (k) => k.name },
          { header: 'KEY', value: (k) => k.prefix + '…' },
          { header: 'CREATED', value: (k) => day(k.createdAt) },
          { header: 'LAST USED', value: (k) => day(k.lastUsedAt) },
          { header: 'STATUS', value: (k) => (k.revokedAt ? 'revoked' : 'active'), style: (s, k) => (k.revokedAt ? chalk.dim(s) : s) },
        ], 'No keys.'))
      }),
    )
  keys
    .command('create <name>')
    .description('create an ingest key for the project; the key is printed once, or with --github never')
    .option('--github', 'store it as a GitHub Actions secret instead of printing it (uses your `gh` sign-in)')
    .option('--repo <owner/name>', 'with --github: the repository (default: the current folder’s)')
    .option('--github-env <name>', 'with --github: a deployment environment’s secret, not the repository’s')
    .option('--secret <name>', 'with --github: the secret’s name (default HOUSTON_INGEST_KEY)')
    .option('--force', 'with --github: replace a secret that exists')
    .action(
      act(async (ctx, name: string, o: SecretOptions & { github?: boolean }) => {
        if (o.github) {
          const r = await keyToGithub(ctx.api(), ctx.project(), name, o)
          const g = r.github
          ctx.print(r, () => [
            fields([['id', r.key.id], ['name', r.key.name], ['secret', g.secret], ['repo', g.repo], ...(g.environment ? [['env', g.environment] as [string, string]] : [])]),
            chalk.dim(g.replaced ? 'Replaced the secret. The key it held still works: revoke it (`houston keys list`) if nothing else uses it.' : 'The key went straight to GitHub and was not shown.'),
          ].join('\n'))
          return
        }
        if (o.repo || o.githubEnv || o.secret || o.force) throw new CliError('--repo, --github-env, --secret and --force go with --github.', { exitCode: EXIT.invalid })
        const r = await ctx.api().request<{ key: NewApiKey }>('POST', `/api/admin/projects/${enc(ctx.project())}/keys`, { body: { name } })
        ctx.print(r, () => [fields([['id', r.key.id], ['name', r.key.name], ['key', r.key.key]]), chalk.dim('Shown once: store it as a secret (it goes in Authorization: Bearer on /v1/*).')].join('\n'))
      }),
    )
  keys
    .command('revoke <keyId>')
    .description('revoke one of the project’s ingest keys')
    .action(
      act(async (ctx, id: string) => {
        const r = await ctx.api().request('DELETE', `/api/admin/projects/${enc(ctx.project())}/keys/${enc(id)}`)
        ctx.print(r, () => `Revoked ${id}.`)
      }),
    )

  const users = program.command('users').description('people who can sign in (admin)')
  users.command('list').description('list users').action(act(async (ctx) => {
    const r = await ctx.api().request<{ users: AdminUser[] }>('GET', '/api/admin/users')
    ctx.print(r, () => userTable(r.users))
  }))
  users
    .command('invite <email>')
    .description('add a user and email them how to sign in')
    .option('--admin', 'as an admin')
    .action(
      act(async (ctx, email: string, o: { admin?: boolean }) => {
        const r = await ctx.api().request<{ user: AdminUser; created: boolean; sent: boolean }>('POST', '/api/admin/users', { body: { email, admin: !!o.admin } })
        ctx.print(r, () => `${r.created ? 'Invited' : 'Already a user:'} ${r.user.email}${r.sent ? '' : ' (no email sent: disabled, or email isn’t set up)'}.`)
      }),
    )
  const userAction = (name: string, desc: string, run: (ctx: Ctx, u: AdminUser) => Promise<unknown>, done: string) =>
    users
      .command(`${name} <user>`)
      .description(`${desc} (by email or id)`)
      .action(
        act(async (ctx, ref: string) => {
          const u = await userRef(ctx, ref)
          const r = await run(ctx, u)
          ctx.print(r, () => `${done} ${u.email}.`)
        }),
      )
  userAction('admin', 'make a user an admin', (ctx, u) => ctx.api().request('POST', `/api/admin/users/${enc(u.id)}/admin`, { body: { admin: true } }), 'Made admin:')
  userAction('unadmin', 'remove admin rights', (ctx, u) => ctx.api().request('POST', `/api/admin/users/${enc(u.id)}/admin`, { body: { admin: false } }), 'Removed admin from')
  userAction('disable', 'stop a user signing in (ends their sessions and CLI tokens)', (ctx, u) => ctx.api().request('POST', `/api/admin/users/${enc(u.id)}/disable`, { body: {} }), 'Disabled')
  userAction('enable', 'let a disabled user sign in again', (ctx, u) => ctx.api().request('POST', `/api/admin/users/${enc(u.id)}/enable`, { body: {} }), 'Enabled')
  userAction('delete', 'delete a user', (ctx, u) => ctx.api().request('DELETE', `/api/admin/users/${enc(u.id)}`), 'Deleted')

  const channels = program.command('channels').description('where monitors and issue alerts are sent (list for everyone; writes admin)')
  channels
    .command('list')
    .description('list channels')
    .option('--details', 'admin view: addresses, masked webhooks, and how many monitors and projects’ issue alerts use each')
    .action(
      act(async (ctx, o: { details?: boolean }) => {
        const r = await ctx.api().request<{ channels: Channel[] }>('GET', o.details ? '/api/admin/channels' : '/api/channels')
        ctx.print(r, () => table(r.channels, [
          { header: 'ID', value: (c) => c.id },
          { header: 'NAME', value: (c) => c.name },
          { header: 'KIND', value: (c) => c.kind ?? c.config?.kind },
          { header: o.details ? 'TO' : 'SUMMARY', value: (c) => (c.config ? sendsTo(c.config) : c.summary) },
          ...(o.details ? [{ header: 'MONITORS', value: (c: Channel) => String(c.monitors ?? 0), right: true }, { header: 'ISSUE ALERTS', value: (c: Channel) => String(c.issueProjects ?? 0), right: true }] : []),
        ], 'No channels.'))
      }),
    )
  channels
    .command('create')
    .description('create an email, Slack or Echo channel (admin)')
    .requiredOption('--name <name>', 'channel name')
    .option('--email <list>', 'comma-separated addresses')
    .option('--slack <url>', 'Slack incoming webhook (https://hooks.slack.com/services/…)')
    .option('--echo <url>', 'Echo’s address (https://echo.example.com)')
    .option('--echo-key <key>', 'the key of an app in Echo')
    .option('--echo-channel <name>', 'the channel there (default: the app’s only one)')
    .action(
      act(async (ctx, o: ChannelFlags) => {
        const r = await ctx.api().request<{ channel: Channel }>('POST', '/api/admin/channels', { body: channelBody(o) })
        ctx.print(r, () => `Created channel ${r.channel.name} (${r.channel.id}).`)
      }),
    )
  channels
    .command('edit <id>')
    .description('change a channel’s name or where it sends (admin)')
    .option('--name <name>', 'channel name')
    .option('--email <list>', 'comma-separated addresses (replaces them)')
    .option('--slack <url>', 'a new Slack webhook')
    .option('--echo <url>', 'a new address of Echo (needs --echo-key)')
    .option('--echo-key <key>', 'a new key of the app in Echo')
    .option('--echo-channel <name>', 'another channel in Echo')
    .action(
      act(async (ctx, id: string, o: ChannelFlags) => {
        const { channels: list } = await ctx.api().request<{ channels: Channel[] }>('GET', '/api/admin/channels')
        const old = list.find((c) => c.id === id)
        if (!old) throw new CliError(`No channel ${id}.`, { exitCode: EXIT.notFound })
        const r = await ctx.api().request<{ channel: Channel }>('PUT', `/api/admin/channels/${enc(id)}`, { body: channelBody(o, { ...old, kind: old.config?.kind ?? old.kind }) })
        ctx.print(r, () => `Saved channel ${r.channel.name}.`)
      }),
    )
  channels
    .command('delete <id>')
    .description('delete a channel (admin)')
    .action(act(async (ctx, id: string) => ctx.print(await ctx.api().request('DELETE', `/api/admin/channels/${enc(id)}`), () => `Deleted ${id}.`)))
  channels
    .command('test <id>')
    .description('send a test message (admin)')
    .action(act(async (ctx, id: string) => ctx.print(await ctx.api().request('POST', `/api/admin/channels/${enc(id)}/test`, { body: {} }), () => 'Sent a test message.')))
}
