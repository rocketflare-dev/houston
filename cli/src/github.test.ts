import { describe, expect, it } from 'vitest'
import type { Client } from './api.ts'
import { CliError } from './errors.ts'
import { keyToGithub, type Gh } from './github.ts'

const KEY = 'hs_probe-key'

function setup(o: { secrets?: string[]; failOn?: string; revokeFails?: boolean } = {}) {
  const log: string[] = []
  const inputs: (string | undefined)[] = []
  const run: Gh = async (args, input) => {
    const cmd = args.slice(0, 2).join(' ')
    log.push(args.join(' '))
    inputs.push(input)
    if (cmd === o.failOn) throw new CliError(`gh failed on ${input}`)
    if (cmd === 'repo view') return '{"url":"https://github.example.com/acme/shop"}'
    return cmd === 'secret list' ? JSON.stringify((o.secrets ?? []).map((name) => ({ name }))) : ''
  }
  const request = async (method: string, path: string) => {
    log.push(`${method} ${path}`)
    if (method === 'DELETE' && o.revokeFails) throw new Error('down')
    return method === 'POST' ? { key: { id: 'k1', name: 'ci', prefix: 'hs_pro', key: KEY } } : {}
  }
  return { log, inputs, run, api: { request } as unknown as Pick<Client, 'request'> }
}

describe('keyToGithub', () => {
  it('hands the key to gh on stdin only, for the repo and environment it checked', async () => {
    const s = setup()
    const r = await keyToGithub(s.api, 'shop', 'ci', { githubEnv: 'production' }, s.run)
    expect(s.log).toEqual([
      'repo view --json url',
      'secret list --repo github.example.com/acme/shop --env=production --json name',
      'POST /api/admin/projects/shop/keys',
      'secret set HOUSTON_INGEST_KEY --repo github.example.com/acme/shop --env=production',
    ])
    expect(s.inputs.at(-1)).toBe(KEY)
    expect(JSON.stringify([r, s.log])).not.toContain(KEY)
    expect(r.github).toMatchObject({ secret: 'HOUSTON_INGEST_KEY', replaced: false })
  })

  it('makes no key when GitHub is unreachable, the secret exists or its name is bad', async () => {
    for (const [s, o] of [
      [setup({ failOn: 'repo view' }), {}],
      [setup({ failOn: 'secret list' }), {}],
      [setup({ secrets: ['HOUSTON_INGEST_KEY'] }), {}],
      [setup(), { secret: 'GITHUB_KEY' }],
    ] as const) {
      await expect(keyToGithub(s.api, 'shop', 'ci', o, s.run)).rejects.toThrow(CliError)
      expect(s.log.some((l) => l.startsWith('POST'))).toBe(false)
    }
    const s = setup({ secrets: ['HOUSTON_INGEST_KEY'] })
    expect((await keyToGithub(s.api, 'shop', 'ci', { force: true }, s.run)).github.replaced).toBe(true)
  })

  it('revokes the key when the secret can’t be set, and never shows it', async () => {
    const s = setup({ failOn: 'secret set' })
    const e = await keyToGithub(s.api, 'shop', 'ci', {}, s.run).catch((x: CliError) => x)
    expect(s.log.at(-1)).toBe('DELETE /api/admin/projects/shop/keys/k1')
    expect((e as CliError).message).not.toContain(KEY)
    const t = setup({ failOn: 'secret set', revokeFails: true })
    await expect(keyToGithub(t.api, 'shop', 'ci', {}, t.run)).rejects.toMatchObject({ hint: expect.stringContaining('k1') })
  })
})
