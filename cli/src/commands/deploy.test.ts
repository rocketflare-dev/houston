import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import pkg from '../../package.json'
import { CliError } from '../errors.ts'
import { deployEvent } from './deploy.ts'

const SHA = '0123456789abcdef0123456789abcdef01234567'
const GITHUB = {
  GITHUB_ACTIONS: 'true',
  GITHUB_SERVER_URL: 'https://github.example.com',
  GITHUB_REPOSITORY: 'acme/shop',
  GITHUB_REF_NAME: 'main',
  GITHUB_SHA: SHA,
  GITHUB_RUN_ID: '99',
  GITHUB_WORKFLOW: 'Deploy',
  GITHUB_ACTOR: 'a-person',
}
const flat = (list: { key: string; value: object }[]) => Object.fromEntries(list.map((a) => [a.key, Object.values(a.value)[0]]))

describe('deployEvent', () => {
  it('is a finished deploy of the service, with the commit and run from GitHub Actions and no person', () => {
    const e = deployEvent({ service: 'api', env: 'production' }, GITHUB)
    expect(e).toMatchObject({ name: 'deployment.finished', severity: 'INFO' })
    expect(flat(e.resource.attributes)).toEqual({ 'service.name': 'api', 'service.version': SHA, 'deployment.environment.name': 'production' })
    expect(flat(e.attributes)).toMatchObject({
      'deployment.status': 'succeeded',
      'vcs.ref.head.revision': SHA,
      'vcs.repository.url.full': 'https://github.example.com/acme/shop',
      'cicd.pipeline.run.id': '99',
      'cicd.pipeline.run.url.full': 'https://github.example.com/acme/shop/actions/runs/99',
    })
    expect(JSON.stringify(e)).not.toContain('a-person')
  })

  it('a failed one is an error; --started has no status; flags win over the environment', () => {
    expect(deployEvent({ service: 'api', status: 'failed' }, {})).toMatchObject({ name: 'deployment.finished', severity: 'ERROR' })
    const started = deployEvent({ service: 'api', started: true, serviceVersion: 'v2', attr: ['vcs.ref.head.name=release'] }, GITHUB)
    expect(started).toMatchObject({ name: 'deployment.started', version: 'v2' })
    expect(flat(started.attributes)).not.toHaveProperty(['deployment.status'])
    expect(started.attributes.filter((a) => a.key === 'vcs.ref.head.name')).toEqual([{ key: 'vcs.ref.head.name', value: { stringValue: 'release' } }])
  })

  it('outside CI sends only what it was told; refuses a bad status', () => {
    expect(flat(deployEvent({ service: 'api' }, { GITHUB_SHA: SHA }).attributes)).toEqual({ 'deployment.status': 'succeeded' })
    expect(() => deployEvent({ service: 'api', status: 'meh' }, {})).toThrow(CliError)
    expect(() => deployEvent({ service: 'api', status: 'failed', started: true }, {})).toThrow(CliError)
  })
})

// The action's shell step, with npx stubbed: what it runs, and what a failure does to the job.
describe('actions/deploy', () => {
  const script = new URL('../../../actions/deploy/deploy.sh', import.meta.url).pathname
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'houston-action-'))
    writeFileSync(join(dir, 'npx'), '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$ARGS_FILE"\nexit "${NPX_EXIT:-0}"\n')
    chmodSync(join(dir, 'npx'), 0o755)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const run = (env: Record<string, string>) => {
    const file = join(dir, 'args')
    const base = { INPUT_SERVICE: 'api', INPUT_ENVIRONMENT: '', INPUT_VERSION: '', INPUT_STATUS: 'success', INPUT_ATTRIBUTES: '', INPUT_FAIL_ON_ERROR: 'false' }
    const r = spawnSync('bash', [script], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, ARGS_FILE: file, HOUSTON_INGEST_KEY: 'hs_probe', ...base, ...env } })
    let args: string[] | null = null
    try {
      args = readFileSync(file, 'utf8').trimEnd().split('\n')
    } catch {
      // npx never ran
    }
    return { code: r.status, out: r.stdout, args }
  }

  it('pins this CLI version and passes inputs as arguments, never through the shell', () => {
    const service = `$(touch ${dir}/pwned)"; echo x`
    const { code, args } = run({ INPUT_SERVICE: service, INPUT_ENVIRONMENT: 'production', INPUT_VERSION: 'v2', INPUT_ATTRIBUTES: 'team=core\n\nnote=a b\n' })
    expect(code).toBe(0)
    expect(args).toEqual(['--yes', `@rocketflare/houston@${pkg.version}`, 'deploy', `--service=${service}`, '--status=succeeded', '--env=production', '--service-version=v2', '--attr=team=core', '--attr=note=a b'])
    expect(execFileSync('ls', [dir], { encoding: 'utf8' })).not.toContain('pwned')
    expect(args?.join(' ')).not.toContain('hs_probe')
  })

  it('the documented examples use this version’s tag', () => {
    for (const f of ['docs/sending-data.md', 'skills/houston/SKILL.md']) {
      const tags = [...readFileSync(new URL(`../../../${f}`, import.meta.url), 'utf8').matchAll(/actions\/deploy@(\S+)/g)].map((m) => m[1])
      expect(new Set(tags), f).toEqual(new Set([`cli-v${pkg.version}`]))
    }
  })

  it('maps the job status; a cancelled job sends nothing', () => {
    expect(run({ INPUT_STATUS: 'failure' }).args).toContain('--status=failed')
    expect(run({ INPUT_STATUS: 'started' }).args).toContain('--started')
    rmSync(join(dir, 'args'))
    expect(run({ INPUT_STATUS: 'cancelled' })).toMatchObject({ code: 0, args: null })
    expect(run({ INPUT_STATUS: 'nope' }).code).toBe(1)
  })

  it('a failed send is a warning, unless fail-on-error', () => {
    expect(run({ NPX_EXIT: '5' })).toMatchObject({ code: 0, out: expect.stringContaining('::warning::') })
    expect(run({ NPX_EXIT: '5', INPUT_FAIL_ON_ERROR: 'true' }).code).toBe(1)
  })
})
