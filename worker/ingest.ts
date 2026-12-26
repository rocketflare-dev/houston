// OTLP/HTTP ingest: POST /v1/logs, /v1/traces, /v1/metrics (protobuf or JSON, optionally gzip), authenticated by a
// project API key. Rows are flattened and validated against the stream schema, then sent: after answering by default
// (INGEST_MODE fire-and-forget, failures are logged and counted), or before it (INGEST_MODE await, a failed send is a
// 503 the exporter retries).
import { Hono, type Context } from 'hono'
import { batches } from '../shared/otlp/batch'
import { DecodeError, decodeRequest, encodeResponse, encodeStatus, type Encoding } from '../shared/otlp/decode'
import { capWarnings, flatten, type Caps } from '../shared/otlp/flatten'
import { STREAMS, type Signal } from '../shared/otlp/schema'
import { partition, type Row } from '../shared/otlp/validate'
import { projectForKey } from './lib/api-keys'
import { isDevMode } from './lib/auth-utils'
import { recordIssues } from './lib/issues/record'
import { recordIngest } from './lib/ingest-stats'
import { readBody } from './lib/otlp-body'
import { allowed, RETRY_AFTER_S } from './lib/rate-limit'
import { hashSql, storeSql } from './lib/sql-texts'
import { forwardToTail } from './lib/tail/gate'

type IngestEnv = { Bindings: Env }

const CONTENT_TYPES: Record<string, Encoding> = { 'application/x-protobuf': 'protobuf', 'application/json': 'json' }
const TYPE: Record<Encoding, string> = { protobuf: 'application/x-protobuf', json: 'application/json' }

// gRPC status codes, used in the google.rpc.Status error body
const INVALID_ARGUMENT = 3
const UNAUTHENTICATED = 16
const RESOURCE_EXHAUSTED = 8
const UNIMPLEMENTED = 12
const UNAVAILABLE = 14
/** Seconds an exporter should wait before retrying after a failed send. */
const RETRY_AFTER = '5'

const send = (encoding: Encoding, status: number, body: Uint8Array | string) =>
  new Response(body as BodyInit, { status, headers: { 'content-type': TYPE[encoding] } })
const fail = (encoding: Encoding, status: number, code: number, message: string) => send(encoding, status, encodeStatus(encoding, code, message))

const apiKey = (c: Context) => {
  const auth = c.req.header('authorization')
  const m = auth && /^Bearer\s+(\S+)\s*$/i.exec(auth)
  return m ? m[1] : (c.req.header('x-api-key')?.trim() ?? null)
}

const WHAT = { logs: 'log records', traces: 'spans', metrics: 'data points' } as const

export const ingest = new Hono<IngestEnv>().basePath('/v1')

ingest.post('/:signal{logs|traces|metrics}', async (c) => {
  const signal = c.req.param('signal') as Signal
  const encoding = CONTENT_TYPES[(c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase()]
  if (!encoding) return fail('json', 415, UNIMPLEMENTED, 'content-type must be application/x-protobuf or application/json')

  const key = await projectForKey(c.env.DB, apiKey(c))
  if (!key) return fail(encoding, 401, UNAUTHENTICATED, 'missing or invalid API key')

  // INGEST_LIMIT per key: 429 with Retry-After, which OTLP exporters retry after
  if (!(await allowed(c.env.INGEST_LIMIT, 'INGEST_LIMIT', key.keyId))) {
    const res = fail(encoding, 429, RESOURCE_EXHAUSTED, 'too many requests for this API key, retry later')
    res.headers.set('retry-after', String(RETRY_AFTER_S))
    return res
  }

  const read = await readBody(c.req.raw)
  if (!read.ok) {
    if (read.error === 'too_large') return fail(encoding, 413, RESOURCE_EXHAUSTED, 'request body too large')
    if (read.error === 'unsupported_encoding') return fail(encoding, 415, UNIMPLEMENTED, 'content-encoding must be gzip or identity')
    return fail(encoding, 400, INVALID_ARGUMENT, 'body could not be decompressed')
  }

  // anything the body makes decode or flatten throw is the sender's fault: 400, never 500
  const stream = STREAMS[signal]
  const now = Date.now()
  const caps: Caps = { dropped: 0, cut: 0 }
  let flat
  try {
    flat = flatten(signal, decodeRequest(signal, encoding, read.body), key.projectId, now, caps)
  } catch (e) {
    const why = e instanceof DecodeError ? e.message : 'the request could not be read'
    if (!(e instanceof DecodeError)) console.error(`ingest ${signal} ${key.projectId}: flatten failed`, e)
    return fail(encoding, 400, INVALID_ARGUMENT, `invalid ${encoding} request: ${why}`)
  }
  // SQL leaves the spans here, so Basin, the tail and issues all get the same rows
  const sql = signal === 'traces' ? await hashSql(flat, !!c.env.DATA) : null
  const { valid, rejected: invalid, reasons } = partition(stream.schema, flat)
  const b = batches(valid)
  if (b.tooBig) reasons.push(`${b.tooBig} too large`)
  const rejected = invalid + b.tooBig

  const record = ({ accepted, failed }: { accepted: number; failed: number }) => {
    if (isDevMode(c.env.APP_URL)) console.log(`ingest ${signal} ${key.projectId}: ${accepted} sent, ${rejected} rejected, ${failed} failed`)
    return recordIngest(c.env.DB, key.projectId, signal, { accepted, rejected, failed, bytes: read.wireBytes, sentBytes: b.bytes }, now).catch((e) =>
      console.error(`ingest_stats ${signal} ${key.projectId}: upsert failed`, e),
    )
  }

  // live tail: the rows that go to the stream, once per request, only while someone is tailing; never blocks or fails ingest
  if (b.batches.length) c.executionCtx.waitUntil(forwardToTail(c.env, key.projectId, signal, b.batches.length === 1 ? b.batches[0] : b.batches.flat()))

  const delivery = deliver(c.env, signal, key.projectId, b.batches)
  // the errors in the rows become issues, once they are sent; never delays or fails ingest
  c.executionCtx.waitUntil(recordIssues(c.env, key.projectId, signal, delivery, b.batches))

  if (sql?.size) c.executionCtx.waitUntil(storeSql(c.env.DATA, key.projectId, delivery, sql))

  if (ingestMode(c.env.INGEST_MODE) === 'fire-and-forget') {
    c.executionCtx.waitUntil(delivery.then(record))
  } else {
    const sent = await delivery
    c.executionCtx.waitUntil(record(sent))
    if (sent.failed) {
      // the whole request is retried, so rows from batches that did go through arrive twice
      const res = fail(encoding, 503, UNAVAILABLE, 'stream unavailable, retry later')
      res.headers.set('retry-after', RETRY_AFTER)
      return res
    }
  }

  // the caps are a warning (partial_success with nothing rejected is allowed by OTLP) next to any rejects
  const warnings = capWarnings(caps)
  const message = [rejected ? `${rejected} ${WHAT[signal]} rejected: ${reasons.join('; ')}` : '', ...warnings].filter(Boolean).join('; ')
  return send(encoding, 200, encodeResponse(signal, encoding, rejected, message))
})

/** `await` sends before answering; anything else (or nothing) is fire-and-forget. */
export const ingestMode = (v: string | undefined): 'await' | 'fire-and-forget' => (v === 'await' ? 'await' : 'fire-and-forget')

ingest.all('*', (c) => c.json({ code: 5, message: 'not found' }, 404))

/**
 * Sends the batches in parallel; counts the rows that went and the rows whose send failed. Never rejects: a send that
 * throws synchronously (or a missing binding) counts as failed like one that rejects, so fire-and-forget always records.
 */
async function deliver(env: Env, signal: Signal, projectId: string, list: Row[][]) {
  const binding = STREAMS[signal].binding
  const stream = env[binding]
  let accepted = 0
  let failed = 0
  const sent = await Promise.allSettled(list.map(async (rows) => stream.send(rows)))
  sent.forEach((r, i) => {
    if (r.status === 'fulfilled') accepted += list[i].length
    else {
      failed += list[i].length
      console.error(`ingest ${signal} ${projectId}: send of ${list[i].length} rows to ${binding} failed`, r.reason)
    }
  })
  return { accepted, failed }
}
