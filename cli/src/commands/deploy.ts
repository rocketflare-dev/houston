// deploy: a deployment.finished (or .started) event for a service, sent with an ingest key from CI or a laptop, so a
// deploy sits next to that service's logs and spans. In GitHub Actions the commit, ref and run come from the
// environment. The GitHub Action (actions/deploy/) is a wrapper around this command.
import chalk from 'chalk'
import type { Command } from 'commander'
import { act } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import type { Env } from '../config.ts'
import { fields } from '../output.ts'
import { attrs, postEvent } from './send.ts'

export type DeployOpts = { service: string; env?: string; serviceVersion?: string; status?: string; started?: boolean; message?: string; attr?: string[] }

/** `deployment.status` values (semconv). */
const STATUSES = ['succeeded', 'failed']

/** What GitHub Actions says about the run, as semconv attributes. Who ran it (GITHUB_ACTOR) is left out on purpose. */
export function githubAttributes(env: Env): Record<string, string> {
  if (env.GITHUB_ACTIONS !== 'true') return {}
  const repo = env.GITHUB_REPOSITORY && `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}`
  const all: Record<string, string | undefined> = {
    'vcs.provider.name': 'github',
    'vcs.repository.url.full': repo,
    'vcs.ref.head.name': env.GITHUB_REF_NAME,
    'vcs.ref.head.type': env.GITHUB_REF_TYPE,
    'vcs.ref.head.revision': env.GITHUB_SHA,
    'cicd.pipeline.name': env.GITHUB_WORKFLOW,
    'cicd.pipeline.run.id': env.GITHUB_RUN_ID,
    'cicd.pipeline.run.url.full': repo && env.GITHUB_RUN_ID && `${repo}/actions/runs/${env.GITHUB_RUN_ID}`,
  }
  return Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => !!e[1]))
}

/** The event for a deploy: its name, severity, line, resource (the deployed service's own) and attributes. */
export function deployEvent(o: DeployOpts, env: Env) {
  const service = o.service.trim()
  if (!service) throw new CliError('--service: the service that was deployed', { exitCode: EXIT.invalid })
  if (o.started && o.status) throw new CliError('--started has no --status yet: pass one or the other', { exitCode: EXIT.invalid })
  const status = o.started ? undefined : (o.status ?? 'succeeded')
  if (status && !STATUSES.includes(status)) throw new CliError(`--status ${status}: ${STATUSES.join(' or ')}`, { exitCode: EXIT.invalid })
  const ci = githubAttributes(env)
  const version = o.serviceVersion || ci['vcs.ref.head.revision']
  const text = (key: string, v: string) => ({ key, value: { stringValue: v } })
  const own = attrs(o.attr)
  const taken = new Set(own.map((a) => a.key))
  const what = [service, version && (/^[0-9a-f]{40}$/.test(version) ? version.slice(0, 7) : version)].filter(Boolean).join(' ')
  const verb = o.started ? 'Deploying' : status === 'failed' ? 'Failed to deploy' : 'Deployed'
  return {
    name: o.started ? 'deployment.started' : 'deployment.finished',
    severity: status === 'failed' ? 'ERROR' : 'INFO',
    message: o.message || `${verb} ${what}${o.env ? ` to ${o.env}` : ''}`,
    version,
    status,
    resource: { attributes: [text('service.name', service), ...(version ? [text('service.version', version)] : []), ...(o.env ? [text('deployment.environment.name', o.env)] : [])] },
    // ids stay strings (a run id is digits); --attr wins over what CI says
    attributes: [...Object.entries({ ...(status && { 'deployment.status': status }), ...ci }).filter(([k]) => !taken.has(k)).map(([k, v]) => text(k, v)), ...own],
  }
}

export function registerDeploy(program: Command) {
  program
    .command('deploy')
    .description('record a deploy of a service, as a deployment.finished event (from CI, with an ingest key)')
    .requiredOption('--service <name>', 'the deployed service’s service.name')
    .option('--env <name>', 'deployment.environment.name, e.g. production')
    .option('--service-version <v>', 'service.version (default in GitHub Actions: the commit)')
    .option('--status <status>', 'succeeded or failed (default succeeded)')
    .option('--started', 'send deployment.started instead, before the deploy')
    .option('--message <text>', 'a line for people to read')
    .option('--attr <k=v...>', 'attributes (repeatable)')
    .option('--key <key>', 'ingest API key (default HOUSTON_INGEST_KEY)')
    .option('--url <url>', 'server (default the profile’s)')
    .action(
      act(async (ctx, o: DeployOpts & { key?: string; url?: string }) => {
        const e = deployEvent(o, ctx.env)
        const now = Date.now()
        await postEvent(ctx, o, e.resource, { ...e, now })
        const out = { sent: 'event', name: e.name, service: o.service, version: e.version ?? null, env: o.env ?? null, status: e.status ?? null, ts: new Date(now).toISOString() }
        ctx.print(out, () => [fields(Object.entries(out)), chalk.dim(`In a minute or two: houston events ${e.name} service=${o.service}`)].join('\n'))
      }),
    )
}
