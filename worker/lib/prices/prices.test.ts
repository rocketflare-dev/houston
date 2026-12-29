// The daily price file: what is taken from it, when it is asked for, and which price a call gets.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_GEN_AI_PRICING } from '../../../otel/src/pricing'
import type { ModelPricesResponse } from '../../../shared/model-prices'
import worker from '../../index'
import { browser, signedIn, testEnv, type TestEnv } from '../test-app'
import { MAX_ENTRIES, parsePrices } from './parse'
import { familyOf } from './providers'
import { CHECKED_KEY, DEPLOY_KEY, DUE_KEY, loadPrices, MAX_FILE_BYTES, MEMO_MS, PRICES_KEY, refreshPrices, REFRESH_MS, resetPrices, RETRY_MS } from './store'

const NOW = Date.parse('2026-12-20T12:00:00Z')
const URL_ = 'https://prices.example.com/list.json'
const entry = (litellm_provider: string, input: unknown = 1e-6, output: unknown = 5e-6, more: object = {}) => ({ litellm_provider, mode: 'chat', input_cost_per_token: input, output_cost_per_token: output, ...more })
const FILE = {
  sample_spec: { litellm_provider: 'one of many', mode: 'chat', input_cost_per_token: 0 },
  'claude-new': entry('anthropic', 4e-6, 2e-5, { cache_read_input_token_cost: 2e-7, cache_creation_input_token_cost: 5e-6 }),
  'gemini/gemini-new': entry('gemini'),
  'vertex_ai/claude-new': entry('vertex_ai-anthropic_models', 5e-6, 2.5e-5),
  'us.anthropic.claude-new': entry('bedrock_converse', 4.4e-6, 2.2e-5),
}

describe('parsePrices', () => {
  const rows = (file: object) => parsePrices(JSON.stringify(file)).table
  it('keeps the providers’ own prices, per 1M tokens, under the bare id', () => {
    expect(parsePrices(JSON.stringify(FILE))).toEqual({
      count: 4,
      table: {
        anthropic: [['claude-new', 4, 20, 0.2, 5]],
        gemini: [['gemini-new', 1, 5, null, null]],
        vertex: [['claude-new', 5, 25, null, null]],
        bedrock: [['us.anthropic.claude-new', 4.4, 22, null, null]],
      },
    })
  })

  it('leaves out resellers, other modes, regions, and what isn’t plainly a price', () => {
    const good = { good: entry('openai') }
    const bad = {
      a: entry('openrouter'), b: { ...entry('openai'), mode: 'image_generation' }, 'azure/eu/c': entry('azure'),
      d: entry('openai', '0.1'), e: entry('openai', -1e-6), f: entry('openai', 1), g: entry('openai', 1e-6, null), h: null, i: [], j: 'x', k: 7,
      'l m': entry('openai'), ['n'.repeat(200)]: entry('openai'), o: entry('constructor'), p: { alias_of: 'good' },
      // 0 is not free
      q: entry('openai', 0, 0), r: entry('openai', 1e-6, 0), s: entry('openai', 0, 1e-6),
    }
    expect(rows({ ...bad, ...good })).toEqual({ openai: [['good', 1, 5, null, null]] })
    expect(rows({ e: { ...entry('openai', 2e-8), mode: 'embedding', output_cost_per_token: undefined } })).toEqual({ openai: [['e', 0.02, 0, null, null]] })
    expect(rows({ w: entry('deepseek', 1e-6, 5e-6, { cache_read_input_token_cost: 0, cache_creation_input_token_cost: 0 }) })).toEqual({ deepseek: [['w', 1, 5, null, 0]] })
  })

  it('keeps models billed for their input alone, by their mode', () => {
    for (const mode of ['decisions', 'extraction']) {
      expect(rows({ 'cloudflare/@cf/x/judge': { ...entry('cloudflare', 2.4e-7, 0), mode } }), mode).toEqual({ cloudflare: [['@cf/x/judge', 0.24, 0, null, null]] })
      expect(() => rows({ x: { ...entry('cloudflare', 0, 0), mode } }), mode).toThrow()
    }
  })

  it('takes hostile keys as names, nothing more', () => {
    const text = `{"__proto__":${JSON.stringify(entry('openai'))},"constructor":{"__proto__":${JSON.stringify(entry('openai'))}},"toString":${JSON.stringify(entry('__proto__'))}}`
    expect(parsePrices(text).table).toEqual({ openai: [['__proto__', 1, 5, null, null]] })
    expect(({} as Record<string, unknown>).litellm_provider).toBeUndefined()
  })

  it('refuses what isn’t such a file, holds nothing of use, or far too much', () => {
    const many = Object.fromEntries(Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => [`m${i}`, entry('openai')]))
    for (const text of ['', '<html>', JSON.stringify(FILE).slice(0, -5), '[]', 'null', '"x"', '{}', JSON.stringify({ a: entry('openrouter') }), JSON.stringify(many)]) expect(() => parsePrices(text), text.slice(0, 20)).toThrow()
  })
})

let t: TestEnv
beforeEach(() => {
  t = testEnv({ GENAI_PRICES_URL: URL_ })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const state = (key: string) => (t.sqlite.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined)?.value
/** A source that answers with `res` (or throws), and what it was asked. */
function source(res: () => Response) {
  const asked: { url: string; init: RequestInit }[] = []
  const f = (async (url: string, init: RequestInit) => (asked.push({ url, init }), res())) as unknown as typeof fetch
  return { asked, f }
}
const ok = (file: unknown = FILE, etag = '"v1"') => new Response(typeof file === 'string' ? file : JSON.stringify(file), { headers: { etag } })

describe('refreshPrices', () => {
  it('stores the prices, once a day', async () => {
    const s = source(ok)
    expect(await refreshPrices(t.env, NOW, s.f)).toBe('stored')
    expect(JSON.parse(state(PRICES_KEY)!)).toMatchObject({ url: URL_, etag: '"v1"', fetchedAt: NOW, count: 4 })
    expect(await refreshPrices(t.env, NOW + 60_000, s.f)).toBe('not_due')
    expect(await refreshPrices(t.env, NOW + REFRESH_MS - 1, s.f)).toBe('not_due')
    expect(s.asked).toHaveLength(1)
    expect(await refreshPrices(t.env, NOW + REFRESH_MS, s.f)).toBe('stored')
  })

  it('asks for changes only, and a 304 keeps what is there', async () => {
    await refreshPrices(t.env, NOW, source(ok).f)
    const before = state(PRICES_KEY)
    const s = source(() => new Response(null, { status: 304 }))
    expect(await refreshPrices(t.env, NOW + REFRESH_MS, s.f)).toBe('unchanged')
    expect(new Headers(s.asked[0].init.headers).get('if-none-match')).toBe('"v1"')
    expect([state(PRICES_KEY), state(CHECKED_KEY), state(DUE_KEY)]).toEqual([before, String(NOW + REFRESH_MS), String(NOW + 2 * REFRESH_MS)])
    // another source's tag means nothing
    t.env.GENAI_PRICES_URL = 'https://other.example.com/list.json'
    const other = source(ok)
    await refreshPrices(t.env, NOW + 2 * REFRESH_MS, other.f)
    expect(new Headers(other.asked[0].init.headers).has('if-none-match')).toBe(false)
  })

  const deployed = (iso: string) => void (t.env.CF_VERSION_METADATA = { id: iso, tag: '', timestamp: iso })

  it('asks for the whole file after a deploy, once, due or not', async () => {
    deployed('2026-12-19T00:00:00Z')
    await refreshPrices(t.env, NOW, source(ok).f)
    deployed('2026-12-20T12:01:00Z')
    const s = source(ok)
    expect((await Promise.all([refreshPrices(t.env, NOW + 120_000, s.f), refreshPrices(t.env, NOW + 120_000, s.f)])).sort()).toEqual(['not_due', 'stored'])
    expect(new Headers(s.asked[0].init.headers).has('if-none-match')).toBe(false)
    // the version before it, still taking turns, asks nothing
    deployed('2026-12-19T00:00:00Z')
    expect(await refreshPrices(t.env, NOW + 180_000, s.f)).toBe('not_due')
    deployed('2026-12-20T12:01:00Z')
    expect(await refreshPrices(t.env, NOW + 240_000, s.f)).toBe('not_due')
    expect(s.asked).toHaveLength(1)
    // the day after, changes only
    const next = source(() => new Response(null, { status: 304 }))
    expect(await refreshPrices(t.env, NOW + 120_000 + REFRESH_MS, next.f)).toBe('unchanged')
    expect(new Headers(next.asked[0].init.headers).get('if-none-match')).toBe('"v1"')
  })

  it('a fetch that fails after a deploy is tried again after an hour, still for the whole file', async () => {
    await refreshPrices(t.env, NOW, source(ok).f)
    deployed('2026-12-20T12:01:00Z')
    await expect(refreshPrices(t.env, NOW + 120_000, source(() => new Response('no', { status: 500 })).f)).rejects.toThrow()
    expect(state(DEPLOY_KEY)).toBe(String(Date.parse('2026-12-20T12:01:00Z')))
    const s = source(ok)
    expect(await refreshPrices(t.env, NOW + 180_000, s.f)).toBe('not_due')
    expect(await refreshPrices(t.env, NOW + 120_000 + RETRY_MS, s.f)).toBe('stored')
    expect(new Headers(s.asked[0].init.headers).has('if-none-match')).toBe(false)
  })

  it('of two overlapping runs only one asks', async () => {
    const s = source(ok)
    expect((await Promise.all([refreshPrices(t.env, NOW, s.f), refreshPrices(t.env, NOW, s.f)])).sort()).toEqual(['not_due', 'stored'])
    expect(s.asked).toHaveLength(1)
  })

  it('a failure keeps the last prices, and is tried again after an hour', async () => {
    await refreshPrices(t.env, NOW, source(ok).f)
    const before = state(PRICES_KEY)
    const chunk = new Uint8Array(1024 * 1024).fill(32)
    let sent = 0
    const endless = () => new Response(new ReadableStream({ pull: (c) => (sent++, c.enqueue(chunk)) }), { headers: { 'content-length': '10' } })
    const failures: [string, () => Response][] = [
      ['an error', () => new Response('no', { status: 500 })],
      ['a redirect', () => new Response(null, { status: 302, headers: { location: 'http://example.com' } })],
      ['no answer', () => { throw new DOMException('timed out', 'TimeoutError') }],
      ['not JSON', () => ok('<html>')],
      ['cut short', () => ok(JSON.stringify(FILE).slice(0, -20))],
      ['less than half of it', () => ok({ 'claude-new': FILE['claude-new'] })],
      ['nothing of use', () => ok({ x: entry('openrouter') })],
      ['too large', endless],
    ]
    let now = NOW + REFRESH_MS
    for (const [what, res] of failures) {
      await expect(refreshPrices(t.env, now, source(res).f), what).rejects.toThrow()
      expect(state(PRICES_KEY), what).toBe(before)
      expect(state(CHECKED_KEY), what).toBe(String(NOW))
      expect(await refreshPrices(t.env, now + RETRY_MS - 1, source(ok).f), what).toBe('not_due')
      now += RETRY_MS
    }
    expect(sent).toBeLessThan(MAX_FILE_BYTES / chunk.length + 5)
    expect(await refreshPrices(t.env, now, source(ok).f)).toBe('stored')
  })

  it('a 304 to a request without a tag is no answer', async () => {
    await expect(refreshPrices(t.env, NOW, source(() => new Response(null, { status: 304 })).f)).rejects.toThrow()
  })

  it('is off without a URL, and takes https only', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = source(ok)
    for (const url of ['', 'http://prices.example.com/list.json', 'file:///etc/passwd', 'nonsense']) {
      t.env.GENAI_PRICES_URL = url
      expect(await refreshPrices(t.env, NOW, s.f), url).toBe('off')
    }
    expect(s.asked).toHaveLength(0)
    expect(state(DUE_KEY)).toBeUndefined()
  })

  it('says nothing about the install', async () => {
    const s = source(ok)
    await refreshPrices(t.env, NOW, s.f)
    expect(s.asked[0].url).toBe(URL_)
    expect(Object.keys(s.asked[0].init.headers as object).sort()).toEqual(['accept', 'user-agent'])
    expect(JSON.stringify(s.asked[0].init.headers)).not.toMatch(/houston|localhost/i)
    expect(s.asked[0].init.body).toBeUndefined()
  })

  it('runs from the cron, whose other work a failure leaves alone', async () => {
    vi.stubGlobal('fetch', async () => new Response('no', { status: 500 }))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pending: Promise<unknown>[] = []
    await worker.scheduled({} as ScheduledController, t.env, { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext)
    await expect(Promise.all(pending)).resolves.toBeDefined()
    expect(error).toHaveBeenCalled()
    expect(state(DUE_KEY)).toBeDefined()
  })
})

describe('the price of a call', () => {
  const price = async (provider: string | null, model: string | null) => {
    const p = (await loadPrices(t.env, NOW)).priceOf(provider, model)
    return p && [p.from, p.input]
  }

  it('is the fetched one of that provider, exact or without its date, else the built-in one', async () => {
    await refreshPrices(t.env, NOW, source(ok).f)
    expect(await price('anthropic', 'claude-new')).toEqual(['fetched', 4])
    expect(await price('anthropic', 'claude-new-20261201')).toEqual(['fetched', 4])
    expect(await price('gcp.vertex_ai', 'claude-new')).toEqual(['fetched', 5])
    expect(await price('aws.bedrock', 'us.anthropic.claude-new')).toEqual(['fetched', 4.4])
    expect(await price('anthropic', 'claude-opus-5-6')).toEqual(['built-in', DEFAULT_GEN_AI_PRICING['claude-opus-5-6'].input])
    expect(await price('workers_ai', '@cf/baai/bge-m3')).toEqual(['built-in', DEFAULT_GEN_AI_PRICING['@cf/baai/bge-m3'].input])
  })

  it('is never another provider’s', async () => {
    await refreshPrices(t.env, NOW, source(ok).f)
    for (const [provider, model] of [['openai', 'claude-new'], ['openrouter', 'claude-new'], ['aws.bedrock', 'claude-new'], ['aws.bedrock', 'eu.anthropic.claude-opus-5-6'], ['azure.ai.openai', 'gpt-4o'], ['groq', '__proto__'], ['anthropic', 'claude-unheard-of'], ['constructor', 'claude-new']])
      expect(await price(provider, model), `${provider} ${model}`).toBeNull()
  })

  it('without a provider, is its maker’s, for a bare id only', async () => {
    await refreshPrices(t.env, NOW, source(ok).f)
    expect(await price(null, 'claude-new')).toEqual(['fetched', 4])
    expect(await price(null, 'gpt-4o')).toEqual(['built-in', DEFAULT_GEN_AI_PRICING['gpt-4o'].input])
    for (const model of ['us.anthropic.claude-new', 'somegateway/claude-new', 'llama-3', null]) expect(await price(null, model), String(model)).toBeNull()
  })

  it('comes from the code alone when fetching is off, or what is stored can’t be read', async () => {
    await refreshPrices(t.env, NOW, source(ok).f)
    expect((await loadPrices(t.env, NOW)).info.fetched).toEqual({ host: 'prices.example.com', at: NOW, checkedAt: NOW, models: 4 })
    t.env.GENAI_PRICES_URL = ''
    expect(await price('anthropic', 'claude-new')).toBeNull()
    expect(await price('openai', 'gpt-4o')).not.toBeNull()
    t.env.GENAI_PRICES_URL = URL_
    t.sqlite.prepare('UPDATE app_state SET value = ? WHERE key = ?').run('{"tab', PRICES_KEY)
    resetPrices()
    expect((await loadPrices(t.env, NOW)).info.fetched).toBeNull()
    expect(await price('openai', 'gpt-4o')).not.toBeNull()
  })

  it('is read from D1 once in a while, not per request', async () => {
    const prepare = vi.spyOn(t.env.DB, 'prepare')
    await loadPrices(t.env, NOW)
    const n = prepare.mock.calls.length
    await loadPrices(t.env, NOW + MEMO_MS - 1)
    expect(prepare.mock.calls.length).toBe(n)
    await loadPrices(t.env, NOW + MEMO_MS)
    expect(prepare.mock.calls.length).toBeGreaterThan(n)
  })
})

describe('GET /api/llm/prices', () => {
  let b: Awaited<ReturnType<typeof signedIn>>
  beforeEach(async () => {
    b = await signedIn(t, 'u1', 'a@example.com')
  })
  const get = async () => (await (await b('/llm/prices')).json()) as ModelPricesResponse
  const find = (r: ModelPricesResponse, provider: string, model: string) => r.prices.filter((p) => p.provider === provider && p.model === model)

  it('needs a sign-in, not an admin or a project', async () => {
    expect((await browser(t)('/llm/prices')).status).toBe(401)
    expect((await get()).prices.length).toBeGreaterThan(0)
  })

  it('lists each price a call would get once, and the last sync', async () => {
    const both = Object.keys(DEFAULT_GEN_AI_PRICING).find((m) => m.startsWith('claude-'))!
    await refreshPrices(t.env, NOW, source(() => ok({ ...FILE, [both]: entry('anthropic', 9e-6) })).f)
    const r = await get()
    expect(r.sync).toMatchObject({ host: 'prices.example.com', checkedAt: NOW, nextAt: NOW + REFRESH_MS })
    expect(find(r, 'vertex', 'claude-new')).toEqual([{ provider: 'vertex', model: 'claude-new', input: 5, output: 25, from: 'fetched' }])
    expect(find(r, 'anthropic', both)).toMatchObject([{ input: 9, from: 'fetched' }])
    expect(find(r, 'openai', 'gpt-4o')).toMatchObject([{ from: 'built-in' }])
    expect(new Set(r.prices.map((p) => `${p.provider} ${p.model}`)).size).toBe(r.prices.length)
  })

  it('before the first sync, or with syncing off, has the built-in ones', async () => {
    const r = await get()
    expect(r.sync).toMatchObject({ host: 'prices.example.com', checkedAt: null, nextAt: null })
    expect(r.prices.every((p) => p.from === 'built-in')).toBe(true)
    t.env.GENAI_PRICES_URL = ''
    expect((await get()).sync.host).toBeNull()
  })
})

it('knows providers by their standard names and the ones senders use', () => {
  const names = { anthropic: 'anthropic', 'anthropic.messages': 'anthropic', openai: 'openai', 'openai.responses': 'openai', 'gcp.gemini': 'gemini', 'gcp.vertex_ai': 'vertex', 'cloudflare.workers_ai': 'cloudflare', workers_ai: 'cloudflare', 'aws.bedrock': 'bedrock', 'azure.ai.openai': 'azure', 'azure.ai.inference': 'azure_ai', mistral_ai: 'mistral', cohere: 'cohere', x_ai: 'xai', deepseek: 'deepseek', Groq: 'groq' }
  for (const [sent, family] of Object.entries(names)) expect(familyOf(sent), sent).toBe(family)
  for (const other of ['', 'example-ai', 'toString', 'openrouter']) expect(familyOf(other), other).toBeUndefined()
})
