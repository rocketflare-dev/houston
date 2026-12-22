// A new ingest key straight into a GitHub Actions secret, through the user's own `gh`. The key goes over stdin: never an
// argument (visible in the process list), never printed.
import { spawn } from 'node:child_process'
import type { NewApiKey } from '../../shared/types.ts'
import type { Client } from './api.ts'
import { CliError, EXIT } from './errors.ts'

export type Gh = (args: string[], input?: string) => Promise<string>

export const gh: Gh = (args, input) =>
  new Promise((ok, fail) => {
    const p = spawn('gh', args, { stdio: 'pipe' })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.stdin.on('error', () => {}) // gh gone before it read: its exit code says why
    p.on('error', (e: NodeJS.ErrnoException) =>
      fail(e.code === 'ENOENT' ? new CliError('The GitHub CLI (`gh`) is not installed.', { hint: 'Install it from https://cli.github.com, then `gh auth login`.' }) : new CliError(`gh: ${e.message}`)))
    p.on('close', (code) => (code === 0 ? ok(out) : fail(new CliError(`gh ${args.slice(0, 2).join(' ')} failed: ${err.trim() || `exit ${code}`}`))))
    p.stdin.end(input ?? '')
  })

export type SecretOptions = { repo?: string; githubEnv?: string; secret?: string; force?: boolean }

/** Checks GitHub first, so a key is only made when it has somewhere to go; revokes it if the secret can't be set. */
export async function keyToGithub(api: Pick<Client, 'request'>, project: string, name: string, o: SecretOptions, run: Gh = gh) {
  const secret = o.secret ?? 'HOUSTON_INGEST_KEY'
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secret) || /^github_/i.test(secret))
    throw new CliError(`${secret} is not a valid secret name.`, { exitCode: EXIT.invalid, hint: 'Letters, digits and _, not starting with a digit or GITHUB_.' })
  if (o.repo?.startsWith('-')) throw new CliError('--repo is owner/name.', { exitCode: EXIT.invalid })
  const url = new URL((JSON.parse(await run(['repo', 'view', ...(o.repo ? [o.repo] : []), '--json', 'url'])) as { url: string }).url)
  const repo = url.host + url.pathname
  const at = ['--repo', repo, ...(o.githubEnv ? [`--env=${o.githubEnv}`] : [])]
  const existing = JSON.parse((await run(['secret', 'list', ...at, '--json', 'name'])) || '[]') as { name: string }[]
  const replaced = existing.some((s) => s.name.toUpperCase() === secret.toUpperCase())
  if (replaced && !o.force)
    throw new CliError(`${repo} already has a secret ${secret}.`, { exitCode: EXIT.invalid, hint: 'Use it as it is, or pass --force to replace it with a new key.' })

  const keys = `/api/admin/projects/${encodeURIComponent(project)}/keys`
  const { key: { key, ...made } } = await api.request<{ key: NewApiKey }>('POST', keys, { body: { name } })
  try {
    await run(['secret', 'set', secret, ...at], key)
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).replaceAll(key, '***')
    const revoked = await api.request('DELETE', `${keys}/${encodeURIComponent(made.id)}`).then(() => true, () => false)
    throw new CliError(why, { hint: revoked ? 'The new key was revoked.' : `The new key is still active: \`houston keys revoke ${made.id}\`.` })
  }
  return { key: made, github: { repo, secret, environment: o.githubEnv ?? null, replaced } }
}
