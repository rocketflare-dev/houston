// `./sql`: one CLIENT span per SQL statement under the active span, recorded at the driver boundary (an ORM's
// logger sees the text but not the timing), with the OTel database names houston shows: `db.system.name`,
// `db.operation.name`, `db.collection.name`, `db.query.summary`, `db.query.text`, `db.response.returned_rows`,
// `server.address`. Parameter values are never read; literals inlined in the text are redacted.
import type { Houston, Span } from './houston.ts'
import type { Attributes } from './otlp.ts'
import { redactErrorMessage, redactSql, summarizeSql } from './sql-text.ts'

export { redactErrorMessage, redactSql, type SqlSummary, summarizeSql } from './sql-text.ts'

/** How statements are described. Every adapter and helper takes these. */
export interface SqlOptions {
  /** `db.system.name`. Default `postgresql`. */
  system?: string
  /** `server.address`, a host name only (`serverAddressOf(url)` reads one). Adapters read it off the client when they can. */
  serverAddress?: string
  /** Send `db.query.text` (redacted and capped). Default: the Houston's `dbQueryText` (`HOUSTON_DB_QUERY_TEXT`), else true. */
  queryText?: boolean
  /** The cap on `db.query.text`, in characters. Default 32768. */
  maxQueryTextLength?: number
  /**
   * Settings (`SET`, `RESET`, `select set_config('name', …)`): `fold` (default) gives them no span and puts
   * their names (never values) in `db.transaction.settings` on the enclosing transaction span, or else in
   * `db.settings` on the next statement's span; `skip` drops them; `span` traces them like any statement.
   */
  noise?: 'fold' | 'skip' | 'span'
}

/** One statement for `traceQuery`. */
export interface SqlQuery extends SqlOptions {
  /** The SQL as sent, with placeholders (`$1`). Never pass the parameter values. */
  text: string
}

/** Default cap on `db.query.text`. */
export const DEFAULT_MAX_QUERY_TEXT = 32_768

/** The host of a connection URL, never its credentials, path or query; undefined if it doesn't parse. */
export function serverAddressOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).hostname || undefined
  } catch {
    return undefined
  }
}

const SQLSTATE = /^[0-9A-Z]{5}$/

/** The SQLSTATE and a value-free message of a database error, read down its `cause` chain. */
export function dbErrorAttributes(error: unknown): { code?: string; type: string; message: string } {
  let current = error
  let innermost: unknown = error
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && SQLSTATE.test(code)) return { code, type: code, message: redactErrorMessage(messageOf(current)) }
    innermost = current
    current = (current as { cause?: unknown }).cause
  }
  return { type: innermost instanceof Error ? innermost.name : 'Error', message: redactErrorMessage(messageOf(innermost)) }
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' ? message : String(error)
}

function failed(span: Span, error: unknown): void {
  try {
    const { code, type, message } = dbErrorAttributes(error)
    span.setAttributes({ 'error.type': type, 'db.response.status_code': code })
    span.addEvent('exception', { 'exception.type': type, 'exception.message': message }) // no stack: it can quote values
    span.setStatus('error', message)
  } catch {
    // telemetry never changes the outcome
  }
}

/** Rows a driver result carries: an array (postgres.js, neon without `fullResults`) or `{ rows }` (pg, neon). */
function returnedRows(result: unknown): number | undefined {
  if (Array.isArray(result)) return result.length
  const rows = (result as { rows?: unknown } | null | undefined)?.rows
  return Array.isArray(rows) ? rows.length : undefined
}

function activeSpan(houston: Houston): Span | undefined {
  const span = houston.activeSpan()
  return span?.isRecording ? span : undefined
}

// ---- spans --------------------------------------------------------------------------------------------------

const transactionSpans = new WeakSet<Span>()
const settingsOn = new WeakMap<Span, string[]>()
const pendingSettings = new WeakMap<Span, string[]>()

function addSetting(map: WeakMap<Span, string[]>, span: Span, name: string): string[] {
  const names = map.get(span) ?? []
  if (!names.includes(name)) names.push(name)
  map.set(span, names)
  return names
}

/**
 * The span for one statement about to run, or null when it gets none: houston off, no parent, transaction
 * control, or a folded or skipped setting. `parent` overrides the active span (a driver's transaction handle).
 */
function startStatement(houston: Houston, text: string, options: SqlOptions, parent?: Span): Span | null {
  try {
    if (!houston.enabled) return null
    const under = parent?.isRecording ? parent : activeSpan(houston)
    if (!under) return null
    const summary = summarizeSql(text)
    if (summary.kind === 'transaction') return null
    const noise = options.noise ?? 'fold'
    if (summary.kind === 'setting' && noise !== 'span') {
      if (noise === 'fold' && summary.name) {
        if (transactionSpans.has(under)) under.setAttribute('db.transaction.settings', [...addSetting(settingsOn, under, summary.name)])
        else addSetting(pendingSettings, under, summary.name)
      }
      return null
    }
    const operation = summary.kind === 'setting' ? 'SET' : summary.operation
    const collection = summary.kind === 'statement' ? summary.collection : undefined
    const querySummary = operation ? (collection ? `${operation} ${collection}` : operation) : undefined
    const system = options.system ?? 'postgresql'
    const attributes: Attributes = {
      'db.system.name': system,
      'db.operation.name': operation,
      'db.collection.name': collection,
      'db.query.summary': querySummary,
      'server.address': options.serverAddress,
    }
    if ((options.queryText ?? houston.dbQueryText) !== false) attributes['db.query.text'] = redactSql(text, options.maxQueryTextLength ?? DEFAULT_MAX_QUERY_TEXT)
    const pending = pendingSettings.get(under)
    if (pending) {
      attributes['db.settings'] = pending
      pendingSettings.delete(under)
    }
    return houston.startSpan(querySummary ?? system, { kind: 'client', attributes, parent: under })
  } catch {
    return null
  }
}

function endStatement(span: Span, result: unknown): void {
  try {
    span.setAttribute('db.response.returned_rows', returnedRows(result))
    span.end()
  } catch {
    // telemetry never changes the outcome
  }
}

/** Run `run` (a statement) under `span` when there is one; the result or error always reaches the caller. */
function settle<T>(span: Span | null, run: () => T | PromiseLike<T>): Promise<Awaited<T>> {
  let pending: T | PromiseLike<T>
  try {
    pending = run()
  } catch (error) {
    if (span) {
      failed(span, error)
      span.end()
    }
    return Promise.reject(error)
  }
  return Promise.resolve(pending).then(
    (result) => {
      if (span) endStatement(span, result)
      return result
    },
    (error) => {
      if (span) {
        failed(span, error)
        span.end()
      }
      throw error
    },
  )
}

/**
 * Run one statement under a CLIENT span named `<operation> <table>`, a child of the active span. `run` is
 * called exactly once; without houston or an active span it simply runs. For drivers the adapters don't cover.
 */
export function traceQuery<T>(houston: Houston, query: SqlQuery, run: () => T | PromiseLike<T>): Promise<Awaited<T>> {
  return settle(startStatement(houston, query.text, query), run)
}

function startTransaction(houston: Houston, options: SqlOptions, parent?: Span, attributes: Attributes = {}): Span | null {
  try {
    if (!houston.enabled) return null
    const under = parent?.isRecording ? parent : activeSpan(houston)
    if (!under) return null
    const span = houston.startSpan('transaction', {
      parent: under,
      attributes: { 'db.system.name': options.system ?? 'postgresql', 'server.address': options.serverAddress, ...attributes },
    })
    transactionSpans.add(span)
    return span
  } catch {
    return null
  }
}

function endTransaction(span: Span, error?: unknown): void {
  if (error !== undefined) failed(span, error)
  span.end()
}

async function inTransaction<T>(houston: Houston, span: Span | null, run: (span: Span | null) => Promise<T> | T): Promise<T> {
  if (!span) return run(null)
  try {
    const result = await houston.withSpan(span, () => run(span))
    endTransaction(span)
    return result
  } catch (error) {
    endTransaction(span, error)
    throw error
  }
}

/**
 * Run `run` (a whole transaction) under one `transaction` span, active for its statements; settings inside it
 * are folded onto it. A throw marks it ERROR and is rethrown. No span without houston or an active span.
 */
export function traceTransaction<T>(houston: Houston, run: () => Promise<T> | T, options: SqlOptions = {}): Promise<T> {
  return inTransaction(houston, startTransaction(houston, options), () => run())
}

// ---- adapters (structural: no driver is imported) -----------------------------------------------------------

const INSTRUMENTED = Symbol.for('@rocketflare/houston-otel/sql')

type Fn = (...args: never[]) => unknown

function mark(target: object): boolean {
  if ((target as { [INSTRUMENTED]?: boolean })[INSTRUMENTED]) return false
  try {
    Object.defineProperty(target, INSTRUMENTED, { value: true })
    return true
  } catch {
    return false
  }
}

/** A host from a client's own options (`host`, `hosts`, `connectionString`), when it shows one. */
function hostOf(client: unknown): string | undefined {
  try {
    const o = (client as { options?: Record<string, unknown> } | null)?.options
    if (!o) return undefined
    const host = Array.isArray(o.host) ? o.host[0] : o.host
    if (typeof host === 'string' && host && !host.startsWith('/')) return host
    return typeof o.connectionString === 'string' ? serverAddressOf(o.connectionString) : undefined
  } catch {
    return undefined
  }
}

const withHost = (options: SqlOptions, client: unknown): SqlOptions =>
  options.serverAddress ? options : { ...options, serverAddress: hostOf(client) }

/**
 * A lazily run query (postgres.js and neon run on the first `then`): patch this one object's `then`, `catch`
 * and `finally` so the span starts when it runs, once however it's awaited, and an unawaited query handed to a
 * batch (neon's `transaction([...])`) is never run by the tracing.
 */
function traceLazy(houston: Houston, text: string, query: unknown, options: SqlOptions, parent?: Span): unknown {
  if (!query || typeof (query as PromiseLike<unknown>).then !== 'function') return query
  if (!parent?.isRecording && !activeSpan(houston)) return query
  const q = query as PromiseLike<unknown>
  const original = q.then
  let traced: Promise<unknown> | undefined
  const run = () => (traced ??= settle(startStatement(houston, text, options, parent), () => original.call(q, (x) => x)))
  const then: PromiseLike<unknown>['then'] = (onFulfilled, onRejected) => run().then(onFulfilled, onRejected)
  try {
    Object.defineProperty(q, 'then', { value: then, configurable: true, writable: true })
    Object.defineProperty(q, 'catch', { value: (onRejected?: (e: unknown) => unknown) => run().catch(onRejected), configurable: true, writable: true })
    Object.defineProperty(q, 'finally', { value: (onFinally?: () => void) => run().finally(onFinally), configurable: true, writable: true })
  } catch {
    // a frozen query object: leave it untraced
  }
  return q
}

/** The last function among `args`, replaced by `wrap(it)`: the callback of `begin` / `savepoint`. */
function wrapCallback(args: unknown[], wrap: (fn: Fn) => Fn): unknown[] {
  let at = args.length - 1
  while (at >= 0 && typeof args[at] !== 'function') at--
  if (at < 0) return args
  const out = [...args]
  out[at] = wrap(args[at] as Fn)
  return out
}

/** What `instrumentPostgresJs` uses of a postgres.js `sql`. */
export interface PostgresJsLike {
  unsafe: Fn
  begin?: Fn
  savepoint?: Fn
}

function patchPostgresJs<S extends PostgresJsLike>(houston: Houston, sql: S, options: SqlOptions, parent?: Span): S {
  if (!mark(sql)) return sql
  const unsafe = sql.unsafe as (text: string, ...rest: unknown[]) => unknown
  sql.unsafe = function (this: unknown, text: string, ...rest: unknown[]) {
    return traceLazy(houston, text, unsafe.call(this, text, ...rest), options, parent)
  } as S['unsafe']
  const begin = sql.begin
  if (typeof begin === 'function') {
    sql.begin = function (this: unknown, ...args: unknown[]) {
      const outer = parent?.isRecording ? parent : activeSpan(houston)
      // one transaction span, unless one is already open around this call (instrumentTransactions)
      const own = outer && transactionSpans.has(outer) ? null : startTransaction(houston, options, parent)
      const under = own ?? outer
      const scoped = (fn: Fn): Fn => ((tx: PostgresJsLike) => (fn as (tx: unknown) => unknown)(patchPostgresJs(houston, tx, options, under))) as Fn
      return inTransaction(houston, own, () => (begin as (...a: unknown[]) => unknown).apply(this, wrapCallback(args, scoped)))
    } as Fn
  }
  const savepoint = sql.savepoint
  if (typeof savepoint === 'function') {
    sql.savepoint = function (this: unknown, ...args: unknown[]) {
      const scoped = (fn: Fn): Fn => ((tx: PostgresJsLike) => (fn as (tx: unknown) => unknown)(patchPostgresJs(houston, tx, options, parent))) as Fn
      return (savepoint as (...a: unknown[]) => unknown).apply(this, wrapCallback(args, scoped))
    } as Fn
  }
  return sql
}

/**
 * postgres.js (`postgres(url)`): `sql.unsafe` (what drizzle runs every statement through) and the handles that
 * `begin` and `savepoint` give their callbacks; `begin` is one `transaction` span. Mutates and returns `sql`.
 * Tagged-template calls (`` sql`…` ``) are not traced.
 */
export function instrumentPostgresJs<S extends PostgresJsLike>(houston: Houston, sql: S, options: SqlOptions = {}): S {
  if (!houston.enabled) return sql
  return patchPostgresJs(houston, sql, withHost(options, sql))
}

/** What `instrumentNeonHttp` uses of the `neon(url)` function. */
export interface NeonHttpLike {
  query: Fn
  transaction?: Fn
}

/**
 * The `@neondatabase/serverless` HTTP function (`neon(url)`): its `query(text, params, opts)`, which drizzle's
 * neon-http driver calls, and `transaction([...])`, one `transaction` span with `db.operation.batch.size`
 * (drizzle's `db.batch`). Patch it before handing it to drizzle, which reads `query` once. Mutates and returns
 * `sql`. Tagged-template calls (`` sql`…` ``) are not traced.
 */
export function instrumentNeonHttp<S extends NeonHttpLike>(houston: Houston, sql: S, options: SqlOptions = {}): S {
  if (!houston.enabled || !mark(sql)) return sql
  const query = sql.query as (text: string, ...rest: unknown[]) => unknown
  sql.query = function (this: unknown, text: string, ...rest: unknown[]) {
    return traceLazy(houston, text, query.call(this, text, ...rest), options)
  } as S['query']
  const transaction = sql.transaction
  if (typeof transaction === 'function') {
    sql.transaction = function (this: unknown, ...args: unknown[]) {
      const size = Array.isArray(args[0]) ? args[0].length : undefined
      const span = startTransaction(houston, options, undefined, { 'db.operation.batch.size': size })
      return inTransaction(houston, span, () => (transaction as (...a: unknown[]) => unknown).apply(this, args))
    } as Fn
  }
  return sql
}

/** What the pg adapters use of a `pg`-compatible client or pool. */
export interface PgQueryable {
  query: Fn
}

/** A `pg`-compatible pool: it says when it opens a client. */
export interface PgPoolLike extends PgQueryable {
  on(event: 'connect', listener: (client: PgQueryable) => void): unknown
}

function textOf(arg: unknown): string | undefined {
  if (typeof arg === 'string') return arg
  const text = (arg as { text?: unknown } | null | undefined)?.text
  return typeof text === 'string' ? text : undefined
}

/** BEGIN / START opens a transaction, COMMIT / END / ROLLBACK / ABORT closes it (ROLLBACK TO SAVEPOINT doesn't). */
function transactionControl(text: string): 'open' | 'close' | undefined {
  const m = /^\s*([a-z]+)(?:\s+(?:work|transaction))?(\s+to\b)?/i.exec(text)
  const word = m?.[1].toUpperCase()
  if (word === 'BEGIN' || word === 'START') return 'open'
  if (word === 'COMMIT' || word === 'END' || word === 'ABORT') return 'close'
  if (word === 'ROLLBACK' && !m?.[2]) return 'close'
  return undefined
}

/**
 * `query` in its promise form. The callback form (which `pg-pool` itself uses on the client it checks out for
 * `pool.query`) passes straight through, so nothing is spanned twice. On a client, `BEGIN` … `COMMIT` /
 * `ROLLBACK` is one `transaction` span its statements nest under (ROLLBACK marks it ERROR).
 */
function patchPgQuery(houston: Houston, target: PgQueryable, options: SqlOptions, transactions: boolean): void {
  if (!mark(target)) return
  const query = target.query as (...args: unknown[]) => unknown
  let open: { span: Span; own: boolean } | undefined
  target.query = function (this: unknown, ...args: unknown[]) {
    const text = textOf(args[0])
    if (text === undefined || typeof args[args.length - 1] === 'function') return query.apply(this, args)
    const run = () => query.apply(this, args) as PromiseLike<unknown>
    // a pool's queries each run on whichever client is free: only a client has a transaction
    const control = transactions ? transactionControl(text) : undefined
    if (control === 'open' && !open?.span.isRecording) {
      const outer = activeSpan(houston)
      if (outer && transactionSpans.has(outer)) open = { span: outer, own: false }
      else {
        const span = startTransaction(houston, options)
        open = span ? { span, own: true } : undefined
      }
      return settle(null, run)
    }
    if (control === 'close' && open) {
      const { span, own } = open
      open = undefined
      const rolledBack = /^\s*(rollback|abort)/i.test(text)
      return settle(null, run).then(
        (result) => {
          if (own) {
            if (rolledBack) span.setStatus('error', 'rollback')
            endTransaction(span)
          }
          return result
        },
        (error) => {
          if (own) endTransaction(span, error)
          throw error
        },
      )
    }
    return settle(startStatement(houston, text, options, open?.span), run)
  } as Fn
}

/**
 * A `pg`-compatible client (`@neondatabase/serverless`'s `Client`, node-postgres): `client.query`, with
 * `BEGIN` … `COMMIT` as one `transaction` span. Mutates and returns `client`.
 */
export function instrumentPgClient<C extends PgQueryable>(houston: Houston, client: C, options: SqlOptions = {}): C {
  if (houston.enabled) patchPgQuery(houston, client, withHost(options, client), true)
  return client
}

/**
 * A `pg`-compatible pool (`@neondatabase/serverless`'s `Pool`, what drizzle's neon-serverless driver takes):
 * `pool.query` and every client it opens (`pool.connect()`, where interactive transactions run). Mutates and
 * returns `pool`.
 */
export function instrumentPgPool<P extends PgPoolLike>(houston: Houston, pool: P, options: SqlOptions = {}): P {
  if (!houston.enabled) return pool
  const opts = withHost(options, pool)
  patchPgQuery(houston, pool, opts, false)
  pool.on('connect', (client) => patchPgQuery(houston, client, opts, true))
  return pool
}

/**
 * `db.transaction(fn, …)` (an ORM's, for drivers the adapters don't cover) as one `transaction` span its
 * statements nest under. The adapters' own transaction spans join it rather than nest. Mutates and returns `db`.
 */
export function instrumentTransactions<D extends { transaction: Fn }>(houston: Houston, db: D, options: SqlOptions = {}): D {
  if (!houston.enabled) return db
  const original = db.transaction
  db.transaction = function (this: unknown, ...args: never[]) {
    return traceTransaction(houston, () => original.apply(this, args) as Promise<unknown>, options)
  } as D['transaction']
  return db
}
