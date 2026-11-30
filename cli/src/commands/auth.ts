// login, logout, whoami, tokens, profiles, skill.
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import chalk from 'chalk'
import type { Command } from 'commander'
import type { CliToken, ProjectRef, User } from '../../../shared/types.ts'
import { ApiError, client } from '../api.ts'
import { DEFAULT_URL, redact } from '../config.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { day, fields, table } from '../output.ts'

type Started = { deviceCode: string; userCode: string; verifyUrl: string; expiresAt: number; interval: number }
type Polled = { status: 'pending' } | { status: 'ok'; token: string; tokenId: string; name: string; expiresAt: number; user: User }

/** Opens a URL in the desktop browser, quietly; false when there's no desktop to open it on. */
function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY || (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY)) return false
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : ['xdg-open', [url]]
  try {
    spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
    return true
  } catch {
    return false
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function login(ctx: Ctx, o: { url?: string; name?: string; browser: boolean }) {
  const url = (o.url ?? ctx.cfg.url).replace(/\/+$/, '')
  if (url === DEFAULT_URL) throw new CliError('Which server?', { exitCode: EXIT.invalid, hint: 'Run `houston login --url https://<your houston>`; it is saved for next time.' })
  if (!/^https?:\/\//.test(url)) throw new CliError(`--url ${url}: needs http:// or https://`, { exitCode: EXIT.invalid })
  const api = ctx.anon(url)
  const s = await api.request<Started>('POST', '/api/auth/cli/start', { body: { name: o.name ?? hostname() } })
  // the page never takes the code from a link: the person types it, so nobody can send them a link with theirs
  const page = s.verifyUrl.replace(/\?.*$/, '') // an older server's URL carried ?code=
  process.stderr.write(`\nIn a browser where you are signed in to houston, open\n\n  ${chalk.bold(page)}\n\n`)
  process.stderr.write(`and enter the code  ${chalk.bold(s.userCode)}\n\n`)
  if (o.browser && openBrowser(page)) ctx.note('Opened your browser.')
  ctx.note('Waiting for the confirmation (Ctrl-C to stop)…')
  let polled: Polled | null = null
  while (Date.now() < s.expiresAt) {
    await sleep(s.interval * 1000)
    try {
      const r = await api.request<Polled>('POST', '/api/auth/cli/poll', { body: { deviceCode: s.deviceCode } })
      if (r.status === 'ok') {
        polled = r
        break
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) continue // a network blip: keep polling
      if (e instanceof ApiError && e.code === 'expired') break
      throw new CliError(e instanceof ApiError && e.code === 'used' ? 'This sign-in was already used.' : `Sign-in failed: ${(e as Error).message}`, { exitCode: EXIT.auth, hint: 'Run `houston login` again.' })
    }
  }
  if (!polled || polled.status !== 'ok') throw new CliError('The sign-in expired before it was confirmed (10 minutes).', { exitCode: EXIT.auth, hint: 'Run `houston login` again.' })
  const name = ctx.cfg.profileName
  const old = ctx.config.profiles[name]
  // keep the default project if it is the same server; else pick the only project, if there's one
  let project = old && old.url === url ? old.project : undefined
  if (!project) {
    const { projects } = await client(url, polled.token).request<{ projects: ProjectRef[] }>('GET', '/api/projects')
    if (projects.length === 1) project = projects[0].slug
  }
  const token = polled.token
  await ctx.save((c) => {
    c.profiles[name] = { url, token, tokenId: polled.tokenId, user: polled.user, ...(project && { project }) }
    if (!c.profiles[c.current]) c.current = name
  })
  const out = { profile: name, url, user: polled.user, token: { id: polled.tokenId, name: polled.name, prefix: redact(polled.token), expiresAt: polled.expiresAt }, project: project ?? null, config: ctx.cfg.file }
  ctx.print(out, () =>
    [
      `${chalk.green('Signed in')} as ${polled.user.email}${polled.user.isAdmin ? ' (admin)' : ''} on ${url}`,
      fields([
        ['profile', name],
        ['token', `${redact(polled.token)} (${polled.name}), saved in ${ctx.cfg.file}`],
        ['project', project ?? 'none yet: run `houston projects use <slug>`'],
      ]),
    ].join('\n'),
  )
}

async function logout(ctx: Ctx, o: { local?: boolean }) {
  const p = ctx.cfg.profile
  if (!p?.token) {
    ctx.print({ ok: true, signedOut: false }, () => 'Not signed in.')
    return
  }
  let revoked = false
  if (!o.local)
    revoked = await ctx
      .api()
      .request('POST', '/api/auth/logout', { body: {} })
      .then(() => true)
      .catch((e) => (ctx.note(`Couldn't revoke the token on the server (${(e as Error).message}); removing it here anyway.`), false))
  await ctx.save((c) => {
    const q = c.profiles[ctx.cfg.profileName]
    if (q) {
      delete q.token
      delete q.tokenId
      delete q.user
    }
  })
  ctx.print({ ok: true, signedOut: true, revoked }, () => `Signed out of ${p.url}${revoked ? ' (token revoked)' : ''}.`)
}

async function whoami(ctx: Ctx) {
  const { user } = await ctx.api().request<{ user: User | null }>('GET', '/api/auth/me')
  if (!user) throw new CliError('Not signed in: the token was revoked or expired.', { exitCode: EXIT.auth, hint: 'Run `houston login`.' })
  const out = { user, url: ctx.cfg.url, profile: ctx.cfg.profileName, project: ctx.cfg.project ?? null, token: { prefix: redact(ctx.cfg.token), source: ctx.cfg.tokenSource } }
  ctx.print(out, () =>
    fields([
      ['user', `${user.email}${user.isAdmin ? ' (admin)' : ''}`],
      ['server', ctx.cfg.url],
      ['profile', ctx.cfg.profileName],
      ['project', ctx.cfg.project ?? '-'],
      ['token', `${redact(ctx.cfg.token)} (${ctx.cfg.tokenSource === 'env' ? 'HOUSTON_TOKEN' : 'config'})`],
    ]),
  )
}

type Listed = CliToken & { current: boolean }

export function registerAuth(program: Command) {
  program
    .command('login')
    .description('sign in through the browser (shows a code; works over SSH) and save a CLI token')
    .option('--url <url>', 'the houston server (saved in the profile)')
    .option('--name <name>', 'name for this token (default: the hostname)')
    .option('--no-browser', 'only print the URL, never open a browser')
    .action(act((ctx, o: { url?: string; name?: string; browser: boolean }) => login(ctx, o)))

  program
    .command('logout')
    .description('revoke this profile’s token on the server and forget it')
    .option('--local', 'only forget it here (no server call)')
    .action(act((ctx, o: { local?: boolean }) => logout(ctx, o)))

  program.command('whoami').description('the signed-in user, server, profile and project').action(act(whoami))

  const tokens = program.command('tokens').description('your CLI sign-ins (one per `houston login`)')
  tokens
    .command('list')
    .description('list your CLI tokens (prefixes only)')
    .action(
      act(async (ctx) => {
        const r = await ctx.api().request<{ tokens: Listed[] }>('GET', '/api/cli-tokens')
        const now = Date.now()
        ctx.print(r, () =>
          table(r.tokens, [
            { header: 'ID', value: (t) => t.id },
            { header: 'NAME', value: (t) => t.name + (t.current ? ' (this one)' : '') },
            { header: 'TOKEN', value: (t) => t.prefix + '…' },
            { header: 'CREATED', value: (t) => day(t.createdAt) },
            { header: 'LAST USED', value: (t) => day(t.lastUsedAt) },
            { header: 'STATUS', value: (t) => (t.revokedAt ? 'revoked' : t.expiresAt <= now ? 'expired' : `active until ${day(t.expiresAt)}`), style: (s, t) => (t.revokedAt || t.expiresAt <= now ? chalk.dim(s) : s) },
          ]),
        )
      }),
    )
  tokens
    .command('revoke <id>')
    .description('revoke one of your CLI tokens')
    .action(
      act(async (ctx, id: string) => {
        const r = await ctx.api().request('DELETE', `/api/cli-tokens/${encodeURIComponent(id)}`)
        ctx.print(r, () => `Revoked ${id}.`)
      }),
    )

  const profiles = program.command('profiles').description('saved servers and sign-ins (local, no server call)')
  profiles
    .command('list')
    .description('list profiles')
    .action(
      act(async (ctx) => {
        const list = Object.entries(ctx.config.profiles).map(([name, p]) => ({ name, current: name === ctx.cfg.profileName, url: p.url, user: p.user?.email ?? null, project: p.project ?? null, signedIn: !!p.token }))
        ctx.print({ current: ctx.cfg.profileName, profiles: list }, () =>
          table(list, [
            { header: '', value: (p) => (p.current ? '*' : ' ') },
            { header: 'PROFILE', value: (p) => p.name },
            { header: 'SERVER', value: (p) => p.url },
            { header: 'USER', value: (p) => (p.signedIn ? p.user : 'signed out') },
            { header: 'PROJECT', value: (p) => p.project },
          ], 'No profiles yet: run `houston login --url <server>`.'),
        )
      }),
    )
  profiles
    .command('use <name>')
    .description('make a profile the default (`--profile` picks one per command)')
    .action(
      act(async (ctx, name: string) => {
        if (!ctx.config.profiles[name]) throw new CliError(`No profile "${name}".`, { exitCode: EXIT.notFound, hint: 'Sign in with `houston login --profile <name> --url <server>`.' })
        await ctx.save((c) => void (c.current = name))
        ctx.print({ current: name }, () => `Using profile ${name}.`)
      }),
    )

  const skill = program.command('skill').description('the agent skill that teaches an agent to use this CLI')
  skill
    .command('install')
    .description('write it to ~/.claude/skills/houston/SKILL.md')
    .option('--dir <dir>', 'skills directory', join(homedir(), '.claude', 'skills'))
    .action(
      act(async (ctx, o: { dir: string }) => {
        const { default: text } = await import('../../../skills/houston/SKILL.md')
        const dir = join(o.dir, 'houston')
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'SKILL.md'), text)
        ctx.print({ path: join(dir, 'SKILL.md') }, () => `Wrote ${join(dir, 'SKILL.md')}.`)
      }),
    )
  skill
    .command('show')
    .description('print it')
    .action(
      act(async () => {
        const { default: text } = await import('../../../skills/houston/SKILL.md')
        process.stdout.write(text)
      }),
    )
}
