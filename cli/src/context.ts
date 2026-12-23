// What every command gets: the resolved profile, an API client, the project, and output that honours --json.
import chalk from 'chalk'
import type { Command } from 'commander'
import { ALL_PROJECTS } from '../../shared/project-scope.ts'
import { client, type Client } from './api.ts'
import { configPath, loadConfig, resolve, saveConfig, type ConfigFile, type Env, type Resolved } from './config.ts'
import { CliError, EXIT } from './errors.ts'
import { inert, json } from './output.ts'

export type Globals = { json?: boolean; project?: string; profile?: string }

export type Ctx = {
  json: boolean
  /** The global flags as given (not filled from the env or profile). */
  flags: Globals
  env: Env
  config: ConfigFile
  cfg: Resolved
  /** Signed in: a client with the token (or a not-signed-in error). */
  api(): Client
  /** No token: login and ingest. */
  anon(url?: string): Client
  /** The project, from --project, HOUSTON_PROJECT or the profile, or an error. */
  project(): string
  /** For a list that takes --all-projects: `*` with it, else project(). */
  projects(all?: boolean): string
  /** stdout: the raw value under --json, else the human rendering. */
  print(raw: unknown, human: () => string): void
  /** stderr: progress and notes, never under --json's stdout. */
  note(msg: string): void
  save(update: (c: ConfigFile) => void): Promise<void>
}

export async function makeCtx(g: Globals, env: Env = process.env): Promise<Ctx> {
  const file = configPath(env)
  const config = await loadConfig(file)
  const cfg = resolve(config, file, env, g)
  const ctx: Ctx = {
    json: !!g.json,
    flags: g,
    env,
    config,
    cfg,
    api() {
      if (!cfg.token) throw new CliError('Not signed in.', { exitCode: EXIT.auth, hint: 'Run `houston login --url <your server>` (or set HOUSTON_TOKEN).' })
      return client(cfg.url, cfg.token)
    },
    anon: (url) => client((url ?? cfg.url).replace(/\/+$/, ''), undefined),
    project() {
      if (!cfg.project) throw new CliError('This command needs a project.', { exitCode: EXIT.invalid, hint: 'Pass --project <slug>, set HOUSTON_PROJECT, or run `houston projects use <slug>`.' })
      return cfg.project
    },
    projects(all) {
      if (all && g.project) throw new CliError('--project or --all-projects, not both.', { exitCode: EXIT.invalid })
      return all ? ALL_PROJECTS : ctx.project()
    },
    print(raw, human) {
      process.stdout.write((g.json ? json(raw) : human()) + '\n')
    },
    note(msg) {
      process.stderr.write(chalk.dim(inert(msg)) + '\n')
    },
    async save(update) {
      update(config)
      await saveConfig(file, config)
    },
  }
  return ctx
}

/** Wraps a command's handler: builds the context, prints errors once, sets the exit code. */
export function act<A extends unknown[]>(fn: (ctx: Ctx, ...args: A) => Promise<void>) {
  return async (...args: unknown[]) => {
    const cmd = args[args.length - 1] as Command
    const g = cmd.optsWithGlobals<Globals>()
    try {
      const ctx = await makeCtx(g)
      await fn(ctx, ...(args.slice(0, -1) as A))
    } catch (e) {
      report(e, !!g.json)
      process.exitCode = e instanceof CliError ? e.exitCode : EXIT.error
    }
  }
}

function report(e: unknown, asJson: boolean) {
  if (e instanceof CliError) {
    process.stderr.write(`${chalk.red('error')} ${inert(e.message)}\n`)
    if (e.hint) process.stderr.write(chalk.dim(`  ${inert(e.hint)}`) + '\n')
    if (asJson) process.stderr.write(json({ error: e.message, exitCode: e.exitCode, ...(e.body !== undefined && { body: e.body }) }) + '\n')
    return
  }
  process.stderr.write(`${chalk.red('error')} ${inert(e instanceof Error ? e.message : String(e))}\n`)
  if (process.env.HOUSTON_DEBUG && e instanceof Error) process.stderr.write(String(e.stack) + '\n')
}
