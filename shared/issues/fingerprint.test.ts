import { describe, expect, it } from 'vitest'
import { exceptionFingerprint, issueId, logFingerprint, normalizeMessage } from './fingerprint.ts'

const print = (type: string, message: string, stack?: string) => exceptionFingerprint({ type, message, stack }).fingerprint
const js = (...frames: string[]) => `Error: x\n${frames.map((f) => `    at ${f}`).join('\n')}`

describe('normalizeMessage', () => {
  it.each([
    ['ids', 'order 3f2a1b9c-1111-4222-8333-444455556666 missing', 'order 0a1b2c3d-1111-4222-9333-444455556666 missing'],
    ['hex and opaque ids', 'req 9f8e7d6c5b4a at 0xfe12 for ord_8fK2x9', 'req 123456789012 at 0x01 for ord_1aB3c4'],
    ['numbers', 'took 3012.5ms, -4 left on 10.0.0.1:5432', 'took 7ms, 12 left on 10.1.22.3:5433'],
    ['quoted values', `no "a \\" b" or 'it's' in \`x\``, `no "c" or 'd' in \`yy\``],
    ['urls', 'GET https://a.example.com/x?y=1 failed', 'GET http://b.example.com/ failed'],
    ['emails', 'no user ann@example.com', 'no user bob.b+x@mail.example.org'],
    ['times', 'expired 2026-12-01T10:00:00.123Z', 'expired 2026-12-02 11:00:00'],
    ['a value whose quote was cut off', 'bad token "abc def', 'bad token "x'],
    ['bound values', 'Failed query: select 1\nparams: ann,secret', 'Failed query: select 1\nparams: bob'],
  ])('hides %s', (_, a, b) => {
    const key = (s: string) => normalizeMessage(s).replaceAll('<id>', '<n>')
    expect(key(a)).toBe(key(b))
    expect(normalizeMessage(a)).not.toBe(a)
  })

  it('leaves words, apostrophes and error codes alone', () => {
    for (const s of ["can't reach the users' cart", 'E11000 duplicate key', 'ERR_HTTP2_STREAM_ERROR', 'user-settings not found']) expect(normalizeMessage(s)).toBe(s)
  })

  it('stays fast and bounded on hostile text', () => {
    const t0 = performance.now()
    for (const b of ['a', 'a-', 'a.', '1', '1.', '"', "'", "'a", '\\', '"\\', 'a@', 'a_', '://', '\n', '\u001b[', '\ud800']) expect(normalizeMessage(b.repeat(40_000)).length).toBeLessThanOrEqual(500)
    expect(performance.now() - t0).toBeLessThan(2_000)
  })
})

describe('exceptionFingerprint', () => {
  it('is the same for two deploys of one error: directory, line numbers and message aside', () => {
    const a = print('TypeError', 'order 1', js('total (/app/src/cart.ts:12:9)', 'handler (/app/src/routes.ts:4:1)', 'run (/app/node_modules/x/index.js:1:1)'))
    const b = print('TypeError', 'order 2', js('total (/home/ci/releases/42/src/cart.ts:15:2)', 'async handler (/home/ci/releases/42/src/routes.ts:9:9)', 'other (/home/ci/node_modules/y/index.js:7:7)'))
    expect(a).toBe(b)
  })

  it('is the same for two builds of a readable bundle', () => {
    const at = (hash: string) => js(`cartTotal (https://shop.example.com/assets/cart-${hash}.js:1:20)`, `loadCart (https://shop.example.com/assets/index-${hash}.js:1:99)`)
    expect(print('Error', 'x', at('BxK3f9a1'))).toBe(print('Error', 'y', at('Dq77xxZb')))
  })

  it('keeps different types, functions and files apart', () => {
    const s = js('total (/app/src/cart.ts:1:1)')
    const all = [print('TypeError', 'x', s), print('RangeError', 'x', s), print('TypeError', 'x', js('sum (/app/src/cart.ts:1:1)')), print('TypeError', 'x', js('total (/app/src/invoice.ts:1:1)'))]
    expect(new Set(all).size).toBe(all.length)
  })

  it('uses five app frames, and recursion depth does not count', () => {
    const frames = Array.from('abcdefg', (c) => `step${c} (/app/src/${c}.ts:1:1)`)
    expect(print('Error', 'x', js(...frames))).toBe(print('Error', 'x', js(...frames.slice(0, 5))))
    expect(print('RangeError', 'x', js(...Array(50).fill('walk (/app/src/w.ts:1:1)')))).toBe(print('RangeError', 'x', js('walk (/app/src/w.ts:1:1)')))
  })

  it('goes by message for minified names, whatever the build called them', () => {
    const a = js('t (https://shop.example.com/assets/index-BxK3f9a1.js:1:200)', 'e.fetch (https://shop.example.com/assets/index-BxK3f9a1.js:1:900)', 'uPe (https://shop.example.com/assets/index-BxK3f9a1.js:1:950)')
    const b = js('n (https://shop.example.com/assets/index-Dq77xxZb.js:1:210)', 'Xt (https://shop.example.com/assets/index-Dq77xxZb.js:1:900)')
    expect(print('Error', 'cart 1 is empty', a)).toBe(print('Error', 'cart 22 is empty', b))
    expect(print('Error', 'cart 1 is empty', a)).not.toBe(print('Error', 'card declined', a))
  })

  it('does not take short names in a source file for minified ones', () => {
    expect(print('Error', 'a', js('go (/app/src/cart.ts:1:1)'))).toBe(print('Error', 'b', js('go (/app/src/cart.ts:1:1)')))
  })

  it('goes by message when a nameless handler tops a single bundle', () => {
    const s = js('index.js:120:4', 'dispatch (index.js:9:9)', 'Object.fetch (index.js:3:3)')
    expect(print('Error', 'no cart', s)).not.toBe(print('Error', 'no stock', s))
  })

  it('goes by message without app frames', () => {
    const s = js('connect (node:net:1:1)', 'query (/app/node_modules/db/index.js:1:1)')
    expect(print('Error', 'timeout after 10 ms', s)).toBe(print('Error', 'timeout after 25 ms'))
    expect(print('Error', 'timeout', s)).not.toBe(print('Error', 'refused', s))
  })

  it('takes a class with or without its module as one', () => {
    expect(print('shop.errors.CartError', 'x')).toBe(print('CartError', 'x'))
  })

  it('has a title without raw values, and the innermost app frame as culprit', () => {
    const f = exceptionFingerprint({ type: 'com.acme.CartError', message: 'no cart for ann@example.com', stack: js('get (node:net:1:1)', 'total (/app/src/cart.ts:1:1)') })
    expect(f.title).toBe('CartError: no cart for <email>')
    expect(f.culprit).toBe('total (cart.ts)')
  })

  it('takes nothing at all', () => {
    expect(exceptionFingerprint({})).toEqual({ fingerprint: '["message","Error",""]', title: 'Error' })
  })
})

describe('logFingerprint', () => {
  const key = (s: string) => logFingerprint(s).fingerprint

  it('groups by normalised message', () => {
    expect(key('job 1 failed')).toBe(key('job 2 failed'))
    expect(key('job 1 failed')).not.toBe(key('job 1 skipped'))
  })

  it('reads the message of a structured body', () => {
    expect(key('{"msg":"job 1 failed","pid":7}')).toBe(key('{"time":1,"msg":"job 2 failed"}'))
    expect(key('{"msg":"job failed"}')).not.toBe(key('{"msg":"job skipped"}'))
    expect(key('{"code":1}')).not.toBe(key('{"reason":1}'))
    for (const s of ['{', '{"a":', '{}', '{"error":null}']) expect(() => key(s)).not.toThrow()
  })

  it('ignores a stack printed in the body, keeping the error around it', () => {
    expect(key('Error: boom\n    at a (/app/src/a.ts:1:1)')).toBe(key('Error: boom\n    at b (/srv/x/b.ts:9:9)\n    at c (/srv/x/c.ts:9:9)'))
    const py = (exc: string) => `job failed\nTraceback (most recent call last):\n  File "/app/a.py", line 1, in f\n    go()\n${exc}`
    expect(key(py('ValueError: bad'))).not.toBe(key(py('KeyError: gone')))
  })
})

describe('issueId', () => {
  const id = { projectId: 'p1', service: 'checkout', env: 'production', fingerprint: 'f' }

  it('is stable, short hex', async () => {
    expect(await issueId(id)).toMatch(/^[0-9a-f]{32}$/)
    expect(await issueId(id)).toBe(await issueId({ ...id }))
  })

  it('differs by project, service, env and fingerprint, and has no ambiguous joins', async () => {
    const all = [id, { ...id, projectId: 'p2' }, { ...id, service: 'cart' }, { ...id, env: 'staging' }, { ...id, env: undefined }, { ...id, env: 'null' }, { ...id, fingerprint: 'g' }, { ...id, service: 'checkout","production' }, { ...id, service: 'checkoutp', env: 'roduction' }]
    expect(new Set(await Promise.all(all.map(issueId))).size).toBe(all.length)
  })

  it('takes a missing env as sent by Basin (null) or left out alike', async () => {
    expect(await issueId({ ...id, env: null })).toBe(await issueId({ ...id, env: undefined }))
  })
})

describe('codes and ids in messages', () => {
  const same = (a: string, b: string) => logFingerprint(a).fingerprint === logFingerprint(b).fingerprint

  it('keeps an HTTP error status apart, and only that', () => {
    expect(same('upstream returned 404', 'upstream returned 500')).toBe(false)
    expect(same('GET /orders failed: 404', 'GET /orders failed: 500')).toBe(false)
    expect(same('HTTP/1.1 502 from api', 'HTTP/1.1 503 from api')).toBe(false)
    expect(same('query returned 12 rows', 'query returned 90 rows')).toBe(true)
    expect(same('order 404 rejected', 'order 500 rejected')).toBe(true)
  })

  it('joins numbered names but not error codes', () => {
    expect(same('login failed for user123', 'login failed for user4567')).toBe(true)
    expect(same('query failed P2002', 'query failed P2025')).toBe(false)
  })
})
