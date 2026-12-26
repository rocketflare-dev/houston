// `./sql`: reading SQL text (summary, redaction), one CLIENT span per statement under the active span, errors,
// transactions and folded settings, the adapters against fakes shaped like neon (HTTP, Pool, Client) and
// postgres.js, and the no-op paths (houston off, no active span). A secret-looking param never leaves.
import { describe, expect, it } from 'vitest'
import { createHouston, disabledHouston, type Houston } from '../src/index.ts'
import {
  dbErrorAttributes,
  instrumentNeonHttp,
  instrumentPgClient,
  instrumentPgPool,
  instrumentPostgresJs,
  instrumentTransactions,
  redactErrorMessage,
  redactSql,
  serverAddressOf,
  summarizeSql,
  traceQuery,
  traceTransaction,
} from '../src/sql.ts'
import { attrs, OPTIONS, recordingFetch } from './helpers.ts'

const SECRET = 'sk_live_do_not_leak_4242'

function setup() {
  const rec = recordingFetch()
  const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
  /** Run `fn` inside one invocation and a request span; the spans it produced. */
  const underRequest = async (fn: () => Promise<unknown>) => {
    let request = { traceId: '', spanId: '' }
    await houston.run(() =>
      houston.span(
        'GET /x',
        async (span) => {
          request = { traceId: span.traceId, spanId: span.spanId }
          await fn().catch(() => {})
        },
        { kind: 'server' },
      ),
    )
    const spans = rec.spans()
    return { request, spans, byName: (name: string) => spans.find((s) => s.name === name), clientSpans: spans.filter((s) => s.kind === 3) }
  }
  return { rec, houston, underRequest }
}

describe('summarizeSql', () => {
  it.each([
    ['select "id", "name" from "orders" where "orders"."id" = $1', 'SELECT', 'orders'],
    ['insert into "items" ("id", "title") values ($1, $2) returning "id"', 'INSERT', 'items'],
    ['update "users" set "last_login_at" = $1 where "users"."id" = $2', 'UPDATE', 'users'],
    ['delete from only "sessions" where "expires_at" < now()', 'DELETE', 'sessions'],
    ['select * from "public"."orders"', 'SELECT', 'public.orders'],
    ['SELECT (select count(*) from "x") AS n, extract(epoch from now()) FROM "calls"', 'SELECT', 'calls'],
    ['with "recent" as (select * from "calls") select * from "recent"', 'SELECT', 'recent'],
    ['with t as (select 1) delete from "runs" where id in (select 1)', 'DELETE', 'runs'],
    ['select * from (select 1) as s', 'SELECT', undefined],
    ['select 1', 'SELECT', undefined],
    ['create index if not exists x on y (z)', 'CREATE', undefined],
  ])('%s', (text, operation, collection) => {
    expect(summarizeSql(text)).toEqual({ kind: 'statement', operation, ...(collection && { collection }) })
  })

  it('tells transaction control and settings apart, keeping only the setting name', () => {
    for (const text of ['begin', 'BEGIN ISOLATION LEVEL serializable', 'commit', 'rollback', 'savepoint sp1', 'release savepoint sp1']) {
      expect(summarizeSql(text)).toEqual({ kind: 'transaction' })
    }
    expect(summarizeSql("select set_config('app.tenant_id', $1, true)")).toEqual({ kind: 'setting', name: 'app.tenant_id' })
    expect(summarizeSql('SET LOCAL role app_user')).toEqual({ kind: 'setting', name: 'role' })
    expect(summarizeSql('set search_path to public')).toEqual({ kind: 'setting', name: 'search_path' })
    expect(summarizeSql('reset app.tenant_id')).toEqual({ kind: 'setting', name: 'app.tenant_id' })
  })
})

describe('redactSql', () => {
  it('replaces every inlined literal and drops comments, keeping placeholders and identifiers', () => {
    const text = `select "col1", t2.x from "t" -- ${SECRET}
      where a = 'it''s ${SECRET}' and b = E'\\'${SECRET}' and c = $$${SECRET}$$
      and d = $tag$ ${SECRET} $tag$ and e = 42 and f = 1.5e3 and g = $1 /* ${SECRET} */ and h = $12`
    const out = redactSql(text)
    expect(out).not.toContain(SECRET)
    expect(out).not.toMatch(/42|1\.5e3/)
    expect(out).toBe('select "col1", t2.x from "t" where a = ? and b = ? and c = ? and d = ? and e = ? and f = ? and g = $1 and h = $12')
  })

  it('an unterminated string is redacted to the end', () => {
    expect(redactSql(`select '${SECRET}`)).toBe('select ?')
  })

  it('mysql: double quotes hold strings and a backslash escapes, only when told', () => {
    const text = `select \`a\` from t where b = "${SECRET}" and c = 'it\\'s ${SECRET}' and d = 1`
    expect(redactSql(text, undefined, true)).toBe('select `a` from t where b = ? and c = ? and d = ?')
    expect(redactSql('select "a" from t')).toBe('select "a" from t')
  })

  it('caps the text, marking the cut', () => {
    const long = `select ${Array.from({ length: 500 }, (_, i) => `"c${i}"`).join(', ')} from "t"`
    const out = redactSql(long, 100)
    expect(out.length).toBe(100)
    expect(out.endsWith('…')).toBe(true)
  })
})

describe('error messages', () => {
  it('drop quoted values and any params line, keep identifiers', () => {
    expect(redactErrorMessage(`invalid input syntax for type uuid: "${SECRET}"`)).toBe('invalid input syntax for type uuid: ?')
    expect(redactErrorMessage('relation "nope" does not exist')).toBe('relation "nope" does not exist')
    expect(redactErrorMessage(`Failed query: select $1\nparams: ${SECRET}`)).toBe('Failed query: select $1')
  })

  it('read the SQLSTATE down the cause chain', () => {
    const driver = Object.assign(new Error('duplicate key value violates unique constraint "u"'), { code: '23505' })
    const wrapped = new Error(`Failed query: insert …\nparams: ${SECRET}`, { cause: driver })
    expect(dbErrorAttributes(wrapped)).toEqual({ code: '23505', type: '23505', message: 'duplicate key value violates unique constraint "u"' })
  })
})

describe('serverAddressOf', () => {
  it('is the host only, never the credentials', () => {
    expect(serverAddressOf(`postgresql://owner:${SECRET}@db.example.test/app?sslmode=require`)).toBe('db.example.test')
    expect(serverAddressOf('not a url')).toBeUndefined()
  })
})

describe('traceQuery', () => {
  it('a statement is a CLIENT child of the active span, with the db semconv names', async () => {
    const { houston, underRequest } = setup()
    const { request, byName } = await underRequest(async () => {
      const result = await traceQuery(houston, { text: 'select * from "orders" where id = $1', serverAddress: 'db.example.test' }, async () => ({
        rows: [{ id: 1 }, { id: 2 }],
      }))
      expect(result.rows).toHaveLength(2)
    })
    const db = byName('SELECT orders')
    expect(db).toMatchObject({ kind: 3, traceId: request.traceId, parentSpanId: request.spanId })
    expect(attrs(db?.attributes)).toEqual({
      'db.system.name': 'postgresql',
      'db.operation.name': 'SELECT',
      'db.collection.name': 'orders',
      'db.query.summary': 'SELECT orders',
      'db.query.text': 'select * from "orders" where id = $1',
      'db.response.returned_rows': 2,
      'server.address': 'db.example.test',
    })
  })

  it('takes another system name', async () => {
    const { houston, underRequest } = setup()
    const { byName } = await underRequest(() => traceQuery(houston, { system: 'sqlite', text: 'select * from t' }, () => []))
    expect(attrs(byName('SELECT t')?.attributes)['db.system.name']).toBe('sqlite')
  })

  it('measures the run', async () => {
    const { houston, underRequest } = setup()
    const { byName } = await underRequest(() => traceQuery(houston, { text: 'select 1' }, () => new Promise((r) => setTimeout(() => r([]), 25))))
    const db = byName('SELECT')
    const ms = Number(BigInt(db?.endTimeUnixNano ?? 0) - BigInt(db?.startTimeUnixNano ?? 0)) / 1e6
    expect(ms).toBeGreaterThanOrEqual(20)
  })

  it('a failing statement is ERROR with an exception event and no values; the error is rethrown', async () => {
    const { houston, underRequest } = setup()
    const error = Object.assign(new Error(`invalid input syntax for type uuid: "${SECRET}"`), { code: '22P02' })
    let caught: unknown
    const { spans, request, byName } = await underRequest(async () => {
      caught = await traceQuery(houston, { text: 'select * from "orders" where id = $1' }, async () => {
        throw error
      }).catch((e) => e)
    })
    expect(caught).toBe(error)
    const db = byName('SELECT orders')
    expect(db?.parentSpanId).toBe(request.spanId)
    expect(db?.status).toMatchObject({ code: 2 })
    expect(attrs(db?.attributes)).toMatchObject({ 'error.type': '22P02', 'db.response.status_code': '22P02' })
    expect(db?.events[0]?.name).toBe('exception')
    expect(attrs(db?.events[0]?.attributes)).toEqual({ 'exception.type': '22P02', 'exception.message': 'invalid input syntax for type uuid: ?' })
    expect(JSON.stringify(spans)).not.toContain(SECRET)
  })

  it('a synchronous throw is recorded and rethrown', async () => {
    const { houston, underRequest } = setup()
    const { byName } = await underRequest(async () => {
      await expect(
        traceQuery(houston, { text: 'select 1' }, () => {
          throw new Error('sync')
        }),
      ).rejects.toThrow('sync')
    })
    expect(byName('SELECT')?.status.code).toBe(2)
  })

  it('redacts literals inlined in the text', async () => {
    const { houston, rec, underRequest } = setup()
    const { byName } = await underRequest(() => traceQuery(houston, { text: `select * from "users" where email = '${SECRET}' and n = 42` }, () => []))
    expect(attrs(byName('SELECT users')?.attributes)['db.query.text']).toBe('select * from "users" where email = ? and n = ?')
    expect(JSON.stringify(rec.posts)).not.toContain(SECRET)
  })

  it('caps the text at 32,768 characters, or as told', async () => {
    const { houston, underRequest } = setup()
    const long = `select ${Array.from({ length: 6000 }, (_, i) => `"c${i}"`).join(', ')} from "t"`
    const { spans } = await underRequest(async () => {
      await traceQuery(houston, { text: long }, () => [])
      await traceQuery(houston, { text: long, maxQueryTextLength: 64 }, () => [])
    })
    const texts = spans.filter((s) => s.kind === 3).map((s) => String(attrs(s.attributes)['db.query.text']))
    expect(texts.map((t) => t.length)).toEqual([32_768, 64])
  })

  it('a batch heavy with SQL goes out as several posts, each under the server’s body cap', async () => {
    const { houston, rec, underRequest } = setup()
    const long = `select ${Array.from({ length: 6000 }, (_, i) => `"c${i}"`).join(', ')} from "t"`
    const { spans } = await underRequest(async () => {
      for (let i = 0; i < 200; i++) await traceQuery(houston, { text: long }, () => [])
    })
    expect(spans.filter((s) => s.kind === 3)).toHaveLength(200)
    const sizes = rec.posts.map((p) => JSON.stringify(p).length)
    expect(sizes.length).toBeGreaterThan(1)
    expect(Math.max(...sizes)).toBeLessThan(8 * 1024 * 1024)
  })

  it('queryText: false leaves the text out', async () => {
    const { houston, underRequest } = setup()
    const { byName } = await underRequest(() => traceQuery(houston, { text: 'select 1', queryText: false }, async () => []))
    expect(attrs(byName('SELECT')?.attributes)['db.query.text']).toBeUndefined()
  })

  it('with no active span, or houston off, it just runs and nothing is sent', async () => {
    const { rec, houston } = setup()
    const value = { rows: [] }
    await houston.run(async () => {
      expect(await traceQuery(houston, { text: 'select 1' }, () => value)).toBe(value)
    })
    expect(rec.spans()).toHaveLength(0)
    expect(await traceQuery(disabledHouston, { text: 'select 1' }, () => value)).toBe(value)
  })
})

describe('noise', () => {
  const statements = (houston: Houston, noise?: 'fold' | 'skip' | 'span') => async () => {
    await traceQuery(houston, { text: "select set_config('app.tenant_id', $1, true)", noise }, () => [])
    await traceQuery(houston, { text: 'SET LOCAL role app_user', noise }, () => [])
    await traceQuery(houston, { text: 'select * from "orders"', noise }, () => [])
    await traceQuery(houston, { text: 'select * from "items"', noise }, () => [])
  }

  it('folds setting names (never values) onto the next statement by default', async () => {
    const { houston, underRequest } = setup()
    const { clientSpans } = await underRequest(statements(houston))
    expect(clientSpans.map((s) => s.name)).toEqual(['SELECT orders', 'SELECT items'])
    expect(attrs(clientSpans[0].attributes)['db.settings']).toEqual(['app.tenant_id', 'role'])
    expect(attrs(clientSpans[1].attributes)['db.settings']).toBeUndefined()
  })

  it('skip drops them, span traces them', async () => {
    const skipped = setup()
    const a = await skipped.underRequest(statements(skipped.houston, 'skip'))
    expect(a.clientSpans.map((s) => s.name)).toEqual(['SELECT orders', 'SELECT items'])
    expect(a.clientSpans.every((s) => attrs(s.attributes)['db.settings'] === undefined)).toBe(true)
    const spanned = setup()
    const b = await spanned.underRequest(statements(spanned.houston, 'span'))
    expect(b.clientSpans.map((s) => s.name)).toEqual(['SET', 'SET', 'SELECT orders', 'SELECT items'])
  })
})

describe('transactions', () => {
  it('traceTransaction: one span, statements under it, control statements skipped, settings folded onto it', async () => {
    const { houston, underRequest } = setup()
    const { request, spans, byName } = await underRequest(() =>
      traceTransaction(houston, async () => {
        await traceQuery(houston, { text: 'begin' }, async () => [])
        await traceQuery(houston, { text: "select set_config('app.tenant_id', $1, true)" }, async () => [])
        await traceQuery(houston, { text: 'update "orders" set name = $1' }, async () => [])
        await traceQuery(houston, { text: 'commit' }, async () => [])
      }),
    )
    expect(spans.map((s) => s.name).sort()).toEqual(['GET /x', 'UPDATE orders', 'transaction'])
    const tx = byName('transaction')
    expect(tx?.parentSpanId).toBe(request.spanId)
    expect(byName('UPDATE orders')?.parentSpanId).toBe(tx?.spanId)
    expect(attrs(tx?.attributes)).toMatchObject({ 'db.system.name': 'postgresql', 'db.transaction.settings': ['app.tenant_id'] })
  })

  it('instrumentTransactions wraps db.transaction; a throw is ERROR and rethrows', async () => {
    const { houston, underRequest } = setup()
    const db = instrumentTransactions(houston, { transaction: async (fn: () => Promise<unknown>) => fn() })
    const boom = new Error('rolled back')
    let caught: unknown
    const { byName } = await underRequest(async () => {
      caught = await db
        .transaction(async () => {
          throw boom
        })
        .catch((e) => e)
    })
    expect(caught).toBe(boom)
    expect(byName('transaction')?.status).toMatchObject({ code: 2 })
  })

  it('houston off leaves the object as it was', () => {
    const transaction = async () => 1
    expect(instrumentTransactions(disabledHouston, { transaction }).transaction).toBe(transaction)
  })
})

// ---- adapters, against fakes shaped like each driver --------------------------------------------------------

/** postgres.js: `unsafe` returns a lazy Promise subclass that runs on the first `then`. */
function fakePostgresJs(log: string[]) {
  class Query extends Promise<unknown[]> {
    static get [Symbol.species]() {
      return Promise
    }
    executed = false
    run!: () => void
    values() {
      return this
    }
    override then<A = unknown[], B = never>(
      onFulfilled?: ((v: unknown[]) => A | PromiseLike<A>) | null,
      onRejected?: ((e: unknown) => B | PromiseLike<B>) | null,
    ): Promise<A | B> {
      if (!this.executed) {
        this.executed = true
        this.run()
      }
      return super.then(onFulfilled, onRejected)
    }
  }
  const make = (text: string, params: unknown[]) => {
    let resolve!: (v: unknown[]) => void
    let reject!: (e: unknown) => void
    const q = new Query((a, b) => {
      resolve = a
      reject = b
    })
    q.run = () => {
      log.push(`${text} ${JSON.stringify(params)}`)
      setTimeout(() => (text.includes('fail') ? reject(new Error('boom')) : resolve([{ a: 1 }])), 5)
    }
    return q
  }
  const sqlFor = () => ({
    unsafe: (text: string, params: unknown[] = []) => make(text, params),
    savepoint: async (fn: (tx: unknown) => Promise<unknown>) => fn(sqlFor()),
  })
  return {
    ...sqlFor(),
    options: { host: ['pg.example.test'] },
    // postgres.js runs the callback from its own connection queue, outside the caller's async context
    begin: async (options: string | ((tx: unknown) => Promise<unknown>), fn?: (tx: unknown) => Promise<unknown>) => {
      const body = typeof options === 'function' ? options : (fn as (tx: unknown) => Promise<unknown>)
      return new Promise((resolve, reject) => setTimeout(() => body(sqlFor()).then(resolve, reject), 1))
    },
  }
}

describe('instrumentPostgresJs', () => {
  it('spans each statement when it runs, once however it is awaited, with the host from its options', async () => {
    const { houston, underRequest } = setup()
    const log: string[] = []
    const sql = instrumentPostgresJs(houston, fakePostgresJs(log))
    const { request, clientSpans } = await underRequest(async () => {
      const q = sql.unsafe('select * from "a" where x = $1', [SECRET])
      expect(await q.values()).toEqual([{ a: 1 }])
      await q
      await q.catch(() => {})
      await sql.unsafe('select fail from "d"').catch(() => {})
    })
    expect(log).toHaveLength(2)
    expect(clientSpans.map((s) => s.name)).toEqual(['SELECT a', 'SELECT d'])
    for (const s of clientSpans) expect(s.parentSpanId).toBe(request.spanId)
    expect(attrs(clientSpans[0].attributes)['server.address']).toBe('pg.example.test')
    expect(clientSpans[1].status).toMatchObject({ code: 2 })
    expect(JSON.stringify(clientSpans)).not.toContain(SECRET)
  })

  it('begin is one transaction span; its statements, and a savepoint’s, nest under it', async () => {
    const { houston, underRequest } = setup()
    const sql = instrumentPostgresJs(houston, fakePostgresJs([]))
    const { request, byName } = await underRequest(() =>
      sql.begin(async (tx) => {
        const t = tx as ReturnType<typeof fakePostgresJs>
        await t.unsafe("select set_config('app.tenant_id', $1, true)", [SECRET])
        await t.unsafe('insert into "b" values ($1)', [SECRET])
        await t.savepoint(async (inner) => (inner as typeof t).unsafe('delete from "c"'))
      }),
    )
    const tx = byName('transaction')
    expect(tx?.parentSpanId).toBe(request.spanId)
    expect(byName('INSERT b')?.parentSpanId).toBe(tx?.spanId)
    expect(byName('DELETE c')?.parentSpanId).toBe(tx?.spanId)
    expect(attrs(tx?.attributes)['db.transaction.settings']).toEqual(['app.tenant_id'])
  })

  it('a begin whose callback throws is an ERROR transaction', async () => {
    const { houston, underRequest } = setup()
    const sql = instrumentPostgresJs(houston, fakePostgresJs([]))
    const { byName } = await underRequest(() =>
      sql.begin(async () => {
        throw new Error('nope')
      }),
    )
    expect(byName('transaction')?.status.code).toBe(2)
  })

  it('outside any span the query object is returned unpatched', async () => {
    const { houston } = setup()
    const sql = instrumentPostgresJs(houston, fakePostgresJs([]))
    const q = sql.unsafe('select 1')
    expect(Object.hasOwn(q, 'then')).toBe(false)
    await q
  })
})

/** The `neon(url)` HTTP function: `query()` gives a lazy thenable that runs on `then` (its `catch` runs it too). */
function fakeNeonHttp(calls: unknown[][]) {
  const lazy = (args: unknown[]) => {
    const execute = async () => {
      calls.push(args)
      return { rows: [{}, {}, {}], rowCount: 3 }
    }
    return {
      queryData: { query: args[0], params: args[1] },
      then: (a?: (v: unknown) => unknown, b?: (e: unknown) => unknown) => execute().then(a, b),
      catch: (b?: (e: unknown) => unknown) => execute().catch(b),
      finally: (f?: () => void) => execute().finally(f),
    }
  }
  return Object.assign(() => {}, {
    query: (...args: unknown[]) => lazy(args),
    transaction: async (queries: { queryData: unknown }[]) => {
      calls.push(['batch', queries.map((q) => q.queryData)])
      return queries.map(() => ({ rows: [] }))
    },
  })
}

describe('instrumentNeonHttp', () => {
  it('spans query(text, params, opts) with the returned rows, passing every argument through', async () => {
    const { houston, underRequest } = setup()
    const calls: unknown[][] = []
    const neon = instrumentNeonHttp(houston, fakeNeonHttp(calls), { serverAddress: 'db.example.test' })
    const { byName, spans } = await underRequest(async () => {
      await neon.query('select * from "orders" where id = $1', [SECRET], { fullResults: true })
    })
    expect(calls).toEqual([['select * from "orders" where id = $1', [SECRET], { fullResults: true }]])
    expect(attrs(byName('SELECT orders')?.attributes)).toMatchObject({ 'db.response.returned_rows': 3, 'server.address': 'db.example.test' })
    expect(JSON.stringify(spans)).not.toContain(SECRET)
  })

  it('a batch runs once, as one transaction span; its queries are never run by the tracing', async () => {
    const { houston, underRequest } = setup()
    const calls: unknown[][] = []
    const neon = instrumentNeonHttp(houston, fakeNeonHttp(calls))
    const { byName, clientSpans, request } = await underRequest(async () => {
      await neon.transaction([neon.query('insert into "a" values ($1)', [SECRET]), neon.query('update "b" set x = $1', [SECRET])])
    })
    expect(calls.map((c) => c[0])).toEqual(['batch'])
    expect(clientSpans).toHaveLength(0)
    expect(byName('transaction')?.parentSpanId).toBe(request.spanId)
    expect(attrs(byName('transaction')?.attributes)['db.operation.batch.size']).toBe(2)
  })

  it('awaiting through catch runs and spans the query once', async () => {
    const { houston, underRequest } = setup()
    const calls: unknown[][] = []
    const neon = instrumentNeonHttp(houston, fakeNeonHttp(calls))
    const { clientSpans } = await underRequest(async () => {
      await neon.query('select 1', []).catch(() => {})
    })
    expect(calls).toHaveLength(1)
    expect(clientSpans).toHaveLength(1)
  })
})

/** A `pg`-compatible client: promise and callback forms of `query`. */
function fakePgClient(log: string[] = []) {
  return {
    options: { connectionString: `postgresql://u:${SECRET}@pool.example.test/db` },
    query: (...args: unknown[]): Promise<{ rows: unknown[] }> => {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text
      log.push(text)
      const cb = args.at(-1)
      if (typeof cb === 'function') {
        cb(null, { rows: [] })
        return Promise.resolve({ rows: [] })
      }
      if (text.includes('fail')) return Promise.reject(Object.assign(new Error('boom'), { code: '42P01' }))
      return Promise.resolve({ rows: [{}] })
    },
  }
}

describe('instrumentPgPool and instrumentPgClient (neon Pool / Client)', () => {
  it('spans pool.query and the promise form on clients it opens, never the callback form', async () => {
    const { houston, underRequest } = setup()
    const listeners: ((c: ReturnType<typeof fakePgClient>) => void)[] = []
    const client = fakePgClient()
    const pool = {
      options: client.options,
      // pg-pool checks a client out and uses the callback form on it
      query: async (...args: unknown[]) => new Promise((resolve) => client.query(args[0], args[1], (_e: unknown, r: unknown) => resolve(r))),
      on: (_event: 'connect', listener: (c: typeof client) => void) => void listeners.push(listener),
      connect: async () => {
        for (const l of listeners) l(client)
        return client
      },
    }
    instrumentPgPool(houston, pool)
    const { clientSpans, spans } = await underRequest(async () => {
      const c = await pool.connect()
      await pool.query('select * from "a"', [])
      await c.query({ text: 'select * from "b" where x = $1', rowMode: 'array' }, [SECRET])
    })
    expect(clientSpans.map((s) => s.name)).toEqual(['SELECT a', 'SELECT b'])
    expect(attrs(clientSpans[0].attributes)['server.address']).toBe('pool.example.test')
    expect(JSON.stringify(spans)).not.toContain(SECRET)
  })

  it('BEGIN … COMMIT on a client is one transaction span its statements nest under', async () => {
    const { houston, underRequest } = setup()
    const client = instrumentPgClient(houston, fakePgClient())
    const { byName, request, clientSpans } = await underRequest(async () => {
      await client.query('begin')
      await client.query("select set_config('app.tenant_id', $1, true)", [SECRET])
      await client.query('update "orders" set x = $1', [SECRET])
      await client.query('commit')
      await client.query('select * from "after"')
    })
    const tx = byName('transaction')
    expect(tx?.parentSpanId).toBe(request.spanId)
    expect(tx?.status.code).toBe(0)
    expect(attrs(tx?.attributes)['db.transaction.settings']).toEqual(['app.tenant_id'])
    expect(byName('UPDATE orders')?.parentSpanId).toBe(tx?.spanId)
    expect(byName('SELECT after')?.parentSpanId).toBe(request.spanId)
    expect(clientSpans.map((s) => s.name)).toEqual(['UPDATE orders', 'SELECT after'])
  })

  it('ROLLBACK ends the transaction as ERROR; ROLLBACK TO SAVEPOINT does not end it', async () => {
    const { houston, underRequest } = setup()
    const client = instrumentPgClient(houston, fakePgClient())
    const { byName } = await underRequest(async () => {
      await client.query('BEGIN')
      await client.query('savepoint s1')
      await client.query('select fail from "x"').catch(() => {})
      await client.query('rollback to savepoint s1')
      await client.query('select * from "y"')
      await client.query('ROLLBACK')
    })
    const tx = byName('transaction')
    expect(tx?.status.code).toBe(2)
    expect(byName('SELECT x')?.parentSpanId).toBe(tx?.spanId)
    expect(byName('SELECT y')?.parentSpanId).toBe(tx?.spanId)
  })

  it('inside instrumentTransactions the client joins the open transaction span instead of nesting one', async () => {
    const { houston, underRequest } = setup()
    const client = instrumentPgClient(houston, fakePgClient())
    const db = instrumentTransactions(houston, {
      transaction: async (fn: () => Promise<unknown>) => {
        await client.query('begin')
        await fn()
        await client.query('commit')
      },
    })
    const { spans, byName } = await underRequest(() => db.transaction(() => client.query('delete from "z"')))
    expect(spans.filter((s) => s.name === 'transaction')).toHaveLength(1)
    expect(byName('DELETE z')?.parentSpanId).toBe(byName('transaction')?.spanId)
  })
})

describe('outside any span', () => {
  it('statements and transactions on every adapter run untraced', async () => {
    const { houston, rec } = setup()
    const client = instrumentPgClient(houston, fakePgClient())
    const pg = instrumentPostgresJs(houston, fakePostgresJs([]))
    const calls: unknown[][] = []
    const neon = instrumentNeonHttp(houston, fakeNeonHttp(calls))
    await houston.run(async () => {
      await client.query('begin')
      await client.query('select * from "a"')
      await client.query('commit')
      await pg.begin(async (tx) => (tx as typeof pg).unsafe('select * from "b"'))
      await neon.query('select 1', [])
      await neon.transaction([neon.query('select 2', [])])
    })
    expect(calls).toHaveLength(2)
    expect(rec.posts).toEqual([])
  })
})

describe('query text from the instance', () => {
  it('a Houston made with dbQueryText: false (HOUSTON_DB_QUERY_TEXT=false) sends no text unless told', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, dbQueryText: false, fetch: rec.fetchImpl })
    await houston.run(() =>
      houston.span('r', async () => {
        await traceQuery(houston, { text: 'select * from "a"' }, () => [])
        await traceQuery(houston, { text: 'select * from "b"', queryText: true }, () => [])
      }),
    )
    const texts = rec.spans().filter((s) => s.kind === 3).map((s) => attrs(s.attributes)['db.query.text'])
    expect(texts).toEqual([undefined, 'select * from "b"'])
  })
})

describe('houston off', () => {
  it('every adapter returns its client unchanged', () => {
    const off: Houston = disabledHouston
    const neon = { query: async () => ({}) }
    const query = neon.query
    expect(instrumentNeonHttp(off, neon).query).toBe(query)
    const pool = { query: async () => ({}), on: () => {} }
    const poolQuery = pool.query
    expect(instrumentPgPool(off, pool).query).toBe(poolQuery)
    const client = fakePgClient()
    const clientQuery = client.query
    expect(instrumentPgClient(off, client).query).toBe(clientQuery)
    const pg = fakePostgresJs([])
    const unsafe = pg.unsafe
    expect(instrumentPostgresJs(off, pg).unsafe).toBe(unsafe)
  })
})

describe('an ORM query error anywhere', () => {
  it('loses its params line before it leaves: span status, exception event and log', async () => {
    const { houston, rec } = setup()
    const error = new Error(`Failed query: select $1::uuid\nparams: ${SECRET},other`)
    await houston.run(async () => {
      await houston
        .span('GET /x', async () => {
          houston.log.error('Unhandled error', {}, error)
          throw error
        })
        .catch(() => {})
    })
    const [span] = rec.spans()
    expect(span?.status).toMatchObject({ code: 2, message: 'Failed query: select $1::uuid' })
    expect(attrs(span?.events[0]?.attributes)['exception.message']).toBe('Failed query: select $1::uuid')
    expect(String(attrs(span?.events[0]?.attributes)['exception.stacktrace'])).toMatch(/^Error: Failed query: select \$1::uuid\n\s+at /)
    expect(rec.logs()).toHaveLength(1)
    expect(JSON.stringify(rec.posts)).not.toContain(SECRET)
  })
})
