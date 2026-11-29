// ~/.config/houston/config.json (dir 700, file 600): named profiles, each a server URL, a CLI token and a default
// project. HOUSTON_URL, HOUSTON_TOKEN, HOUSTON_PROJECT and HOUSTON_PROFILE override it; HOUSTON_CONFIG moves the file.
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { CliError } from './errors.ts'

/** Placeholder: `houston login --url <your server>` saves the real one. */
export const DEFAULT_URL = 'https://houston.example.com'
export const DEFAULT_PROFILE = 'default'

export type Profile = { url: string; token?: string; tokenId?: string; project?: string; user?: { id: string; email: string; isAdmin: boolean } }
export type ConfigFile = { current: string; profiles: Record<string, Profile> }

export type Env = Record<string, string | undefined>

export const configPath = (env: Env = process.env) =>
  env.HOUSTON_CONFIG || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'houston', 'config.json')

export async function loadConfig(file: string): Promise<ConfigFile> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { current: DEFAULT_PROFILE, profiles: {} }
    throw e
  }
  try {
    const c = JSON.parse(text) as Partial<ConfigFile>
    const profiles: Record<string, Profile> = {}
    for (const [k, p] of Object.entries(c.profiles ?? {})) if (p && typeof p.url === 'string') profiles[k] = p
    return { current: typeof c.current === 'string' ? c.current : DEFAULT_PROFILE, profiles }
  } catch {
    throw new CliError(`${file} isn't valid JSON`, { hint: 'Fix it or delete it, then run `houston login` again.' })
  }
}

export async function saveConfig(file: string, c: ConfigFile) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 })
  // mode only applies when the file is created
  await chmod(file, 0o600)
}

export type Resolved = {
  file: string
  profileName: string
  profile: Profile | undefined
  url: string
  token?: string
  project?: string
  /** where the token came from, for whoami */
  tokenSource: 'env' | 'config' | 'none'
}

/** File, then env, then flags. */
export function resolve(c: ConfigFile, file: string, env: Env, flags: { profile?: string; project?: string }): Resolved {
  const profileName = flags.profile || env.HOUSTON_PROFILE || c.current || DEFAULT_PROFILE
  const profile = c.profiles[profileName]
  const token = env.HOUSTON_TOKEN || profile?.token
  return {
    file,
    profileName,
    profile,
    url: (env.HOUSTON_URL || profile?.url || DEFAULT_URL).replace(/\/+$/, ''),
    token,
    project: flags.project || env.HOUSTON_PROJECT || profile?.project,
    tokenSource: env.HOUSTON_TOKEN ? 'env' : profile?.token ? 'config' : 'none',
  }
}

/** A token as it may be shown: its prefix. */
export const redact = (t: string | undefined) => (t ? `${t.slice(0, 12)}…` : '-')
