import { describe, expect, it } from 'vitest'
import { applyOverlay, parseJsonc, placeholders, type Config } from './deploy-config.ts'

// dynamic so the app/worker tsconfigs (no node types) still typecheck this file
const fs = (await import('node:' + 'fs')) as { readFileSync(p: string, e: 'utf8'): string }
const read = (f: string) => parseJsonc(fs.readFileSync(new URL(`../${f}`, (import.meta as unknown as { url: string }).url).pathname, 'utf8')) as Config

describe('parseJsonc', () => {
  it('drops comments and trailing commas, not string contents', () => {
    const v = parseJsonc('{\n  // c\n  "a": "https://x//y", /* b */ "b": ["/*", "\\"//"],\n}')
    expect(v).toEqual({ a: 'https://x//y', b: ['/*', '"//'] })
  })
  it('reads wrangler.jsonc and the overlay example', () => {
    expect(read('wrangler.jsonc').name).toBe('houston')
    expect(read('deploy.example.jsonc').vars).toBeTypeOf('object')
  })
})

describe('applyOverlay', () => {
  const base: Config = { name: 'w', vars: { A: '1', B: '2' }, pipelines: [{ binding: 'X', stream: 'a' }], main: 'm' }
  it('merges vars and replaces other keys', () => {
    const out = applyOverlay(base, { $schema: 's', vars: { B: '3' }, pipelines: [{ binding: 'Y', stream: 'b' }] })
    expect(out).toEqual({ name: 'w', main: 'm', vars: { A: '1', B: '3' }, pipelines: [{ binding: 'Y', stream: 'b' }] })
    expect(base.vars).toEqual({ A: '1', B: '2' })
  })
})

describe('placeholders', () => {
  it('finds the placeholder ids wrangler.jsonc ships with', () => {
    expect(placeholders(read('wrangler.jsonc')).sort()).toEqual(['d1_databases[0].database_id', 'kv_namespaces[0].id', 'pipelines[0].stream', 'pipelines[1].stream', 'pipelines[2].stream'])
  })
  it('covers every placeholder in the example overlay, and finds none once its slots are filled', () => {
    const example = read('deploy.example.jsonc')
    expect(placeholders(applyOverlay(read('wrangler.jsonc'), example)).length).toBeGreaterThan(0)
    const filled = JSON.parse(JSON.stringify(example).replace(/"<[^"]*>"/g, '"x"'))
    expect(placeholders(applyOverlay(read('wrangler.jsonc'), filled))).toEqual([])
  })
})
