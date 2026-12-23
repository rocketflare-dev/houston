import { describe, expect, it } from 'vitest'
import { normalizePath, parseStack } from './stack.ts'

const app = (text: string) => parseStack(text).frames.filter((f) => f.app).map((f) => [f.fn, f.file])

describe('normalizePath', () => {
  it.each([
    ['the deploy directory', ['/app/src/orders/total.ts', '/home/ci/shop/src/orders/total.ts', '/var/task/src/orders/total.ts', 'C:\\work\\shop\\src\\orders\\total.ts', 'src/orders/total.ts', 'file:///srv/shop/src/orders/total.ts']],
    ['a release directory', ['/srv/shop/releases/20261201101500/orders/pay.js', '/srv/shop/releases/20261202090000/orders/pay.js', '/srv/shop/orders/pay.js']],
    ['the origin and query', ['https://shop.example.com/assets/cart.js?v=1', 'https://cdn.example.com/assets/cart.js?v=2#x', 'http://localhost:3000/assets/cart.js']],
    ['a content hash', ['/app/dist/index-BxK3f9a1.js', '/app/dist/index-Dq_7-xZb.js', '/app/dist/index.3f2a1b9c4d5e6f70.js', '/app/dist/index.js', '/app/dist/index-KMZQWXYB.js']],
    ['a numbered chunk', ['https://a.example.com/js/4821.3f2a1b9c.chunk.js', 'https://a.example.com/js/77.aa2a1b9d.chunk.js']],
    ['a bundler scheme', ['webpack-internal:///(rsc)/./src/cart.ts', 'webpack://shop/./src/cart.ts', '/app/src/cart.ts']],
  ])('drops %s', (_, paths) => {
    expect(new Set(paths.map(normalizePath)).size).toBe(1)
  })

  it('keeps what tells two files apart', () => {
    const paths = ['/app/src/user-settings.js', '/app/src/user-profile.js', '/app/app/api/users/route.ts', '/app/app/api/orders/route.ts', '/app/packages/api/src/index.ts', '/app/packages/jobs/src/index.ts']
    expect(new Set(paths.map(normalizePath)).size).toBe(paths.length)
  })
})

describe('parseStack: JavaScript', () => {
  it('reads V8 frames, innermost first, and skips dependencies and the runtime', () => {
    const s = parseStack(`TypeError: Cannot read properties of undefined (reading 'total')
    at cartTotal (/app/src/cart.ts:12:9)
    at Array.map (<anonymous>)
    at async Object.handler [as fetch] (file:///app/src/routes/(shop)/cart.ts:40:3)
    at new Basket (/app/src/basket.ts:3:1)
    at /app/src/server.ts:8:2
    at dispatch (/app/node_modules/@acme/router/dist/index.js:1:200)
    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)
    at emit (events.js:314:20)
    at eval (eval at run (/app/src/x.ts:1:1), <anonymous>:1:1)`)
    expect(s.lang).toBe('js')
    expect(s.frames).toHaveLength(9)
    expect(s.frames.filter((f) => f.app).map((f) => [f.fn, f.file])).toEqual([
      ['cartTotal', 'cart.ts'],
      ['handler', 'routes/(shop)/cart.ts'],
      ['new Basket', 'basket.ts'],
      ['', 'server.ts'],
    ])
  })

  it('reads the browser form, with an @ in the path', () => {
    const s = parseStack(`cartTotal@https://shop.example.com/assets/cart-BxK3f9a1.js:1:200
async*load/<@https://shop.example.com/assets/index.js:3:4
@https://shop.example.com/assets/index.js:9:9
get@https://shop.example.com/node_modules/@acme/http/index.js:2:2
[native code]
forEach@[native code]`)
    expect(s.frames.map((f) => [f.fn, f.file, f.app])).toEqual([
      ['cartTotal', 'assets/cart.js', true],
      ['load', 'assets/index.js', true],
      ['', 'assets/index.js', true],
      ['get', 'node_modules/@acme/http/index.js', false],
      ['forEach', '[native code]', false],
    ])
  })

  it('takes a Worker bundle at the root as the app', () => {
    expect(app('Error: x\n    at Object.fetch (index.js:120:4)\n    at handle2 (worker.js:3:1)')).toEqual([['fetch', 'index.js'], ['handle', 'worker.js']])
  })

  it('parses a real stack', () => {
    const s = parseStack(new Error('two\nlines (x)').stack!)
    expect(s.lang).toBe('js')
    expect(s.frames.find((f) => f.app)?.file).toMatch(/stack\.test\.ts$/)
  })

  it('stops at a printed cause', () => {
    expect(app('Error: a\n    at outer (/app/src/a.ts:1:1) {\n  [cause]: Error: b\n      at inner (/app/src/b.ts:1:1)')).toEqual([['outer', 'a.ts']])
    expect(app('Error: a\n    at outer (/app/src/a.ts:1:1)\nCaused by: Error: b\n    at inner (/app/src/b.ts:1:1)')).toEqual([['outer', 'a.ts']])
  })
})

describe('parseStack: Java', () => {
  const trace = `com.acme.OrderException: failed
\tat com.acme.shop.OrderService.total(OrderService.java:42)
\tat com.acme.shop.OrderService.lambda$all$3(OrderService.java:50)
\tat com.acme.shop.Orders$1.run(Orders.java:7)
\tat com.acme.shop.OrderService$$Lambda$14/0x0000000800066840.run(Unknown Source)
\tat org.springframework.web.Servlet.service(Servlet.java:1) ~[web.jar!/:6.1]
\tat java.base/java.lang.Thread.run(Thread.java:829)
Caused by: java.sql.SQLException: down
\tat com.acme.db.Pool.get(Pool.java:9)
\t... 12 more`

  it('reads frames of the outermost exception, without lambda and anonymous class numbers', () => {
    const s = parseStack(trace)
    expect(s.lang).toBe('java')
    expect(s.frames).toHaveLength(6)
    expect(s.frames.filter((f) => f.app)).toEqual([
      { fn: 'OrderService.total', file: 'com/acme/shop/OrderService.java', app: true },
      { fn: 'OrderService.lambda$all', file: 'com/acme/shop/OrderService.java', app: true },
      { fn: 'Orders.run', file: 'com/acme/shop/Orders.java', app: true },
    ])
  })
})

describe('parseStack: Python', () => {
  const block = (fn: string, exc: string) => `Traceback (most recent call last):
  File "/usr/lib/python3.12/threading.py", line 1012, in run
    self._target()
  File "/app/shop/views.py", line 10, in ${fn}
    return total(cart)
           ^^^^^^^^^^^
  File "/app/shop/cart.py", line 5, in total
    raise ValueError(cart)
  File "/app/.venv/lib/python3.12/site-packages/orm/query.py", line 5, in get
    x()
${exc}
`
  it('puts the innermost frame first', () => {
    const s = parseStack(block('view', 'ValueError: bad'))
    expect(s.lang).toBe('python')
    expect(s.frames.map((f) => [f.fn, f.app])).toEqual([['get', false], ['total', true], ['view', true], ['run', false]])
    expect(app(block('view', 'ValueError: bad'))[0]).toEqual(['total', 'shop/cart.py'])
  })

  it('takes the outermost exception of a chain, which is printed last', () => {
    for (const link of ['The above exception was the direct cause of the following exception:', 'During handling of the above exception, another exception occurred:'])
      expect(app(`${block('first', 'KeyError: 1')}\n${link}\n\n${block('second', 'ValueError: bad')}`).map(([fn]) => fn)).toEqual(['total', 'second'])
  })

  it('takes the outer traceback of an exception group', () => {
    expect(
      app(`  + Exception Group Traceback (most recent call last):
  |   File "/app/shop/jobs.py", line 3, in run_all
  |     raise ExceptionGroup("x", errors)
  | ExceptionGroup: x (1 sub-exception)
  +-+---------------- 1 ----------------
    | Traceback (most recent call last):
    |   File "/app/shop/one.py", line 1, in one
    | ValueError: bad
    +------------------------------------`),
    ).toEqual([['run_all', 'shop/jobs.py']])
  })

  it('gives no frames when the innermost ones were cut off', () => {
    const t = block('view', 'ValueError: bad')
    expect(parseStack(t.slice(0, t.indexOf('File "/app/shop/cart.py"') + 30)).frames).toEqual([])
  })
})

describe('parseStack: hostile input', () => {
  it.each(['', 'nope', 'at least one (thing) failed', 'started\nat 10:30:15', 'a@b.example.com', 'at (', 'at )', '@', 'File "', 'File "x", line ', 'Traceback (most recent call last):'])('finds nothing in %j', (s) => {
    expect(parseStack(s).frames).toEqual([])
  })

  it('takes a value that is no string', () => {
    for (const v of [null, undefined, 1, {}]) expect(parseStack(v as unknown as string).frames).toEqual([])
  })

  it('never throws, and keeps the top frames, wherever a stack is cut', () => {
    const s = 'Error: x\n    at one (/app/src/a.ts:1:1)\n    at two (/app/src/b.ts:22:33)\n    at com.acme.A.b(A.java:1)'
    for (let i = 0; i <= s.length; i++) expect(() => parseStack(s.slice(0, i))).not.toThrow()
    expect(app(s.slice(0, 60))).toEqual([['one', 'a.ts']])
  })

  it('stays fast and bounded on 32 KB of anything', () => {
    const bits = ['at ', 'at a (', '(', ')', ':1', ':1:1', '@', '\n', ' ', '1', 'a.', 'a-', '/', '$1', 'File "', '| ', '/<', '\\', 'at x (/a.js:1:1)\n', '  File "/a.py", line 1, in f\n']
    const t0 = performance.now()
    for (const b of bits)
      for (const lead of ['', 'at ', 'Traceback (most recent call last):\n', 'f@https://']) expect(parseStack(lead + b.repeat(Math.ceil(32_768 / b.length))).frames.length).toBeLessThanOrEqual(200)
    expect(performance.now() - t0).toBeLessThan(3_000)
  })
})
