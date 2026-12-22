/**
 * pinoStream through pino's real Node build: JSON lines map to records (level, msg, err, fields), correlate with the
 * active span directly and through multistream, filter by level, and keep bound values out.
 * The pino adapter through pino's real browser build (the one a Worker bundle gets): levels map to
 * severities, child bindings and the merge object become attributes, `err` becomes `exception.*`,
 * printf arguments are substituted, and lines are correlated with the active span. Below the
 * logger's level nothing is sent.
 */
// @ts-expect-error pino's browser build has no type declarations of its own.
import pinoBrowser from 'pino/browser.js'
import { Writable } from 'node:stream'
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import { createHouston } from '../src/index.ts'
import { fromPinoEvent, fromPinoLine, pinoStream, pinoTransmit } from '../src/pino.ts'
import { attrs, OPTIONS, recordingFetch } from './helpers.ts'

type BrowserPino = (options: unknown) => {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
  child: (bindings: Record<string, unknown>) => ReturnType<BrowserPino>
}

describe('pinoTransmit', () => {
  it('turns pino calls into houston log records, correlated with the active span', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const logger = (pinoBrowser as BrowserPino)({
      level: 'info',
      browser: {
        asObject: true,
        write: () => {},
        transmit: pinoTransmit(houston, { omit: ['env'] }),
      },
      serializers: {
        err: (pinoBrowser as { stdSerializers: { err: unknown } }).stdSerializers.err,
      },
    })
    let traceId = ''
    await houston.run(async () => {
      await houston.span('request', span => {
        traceId = span.traceId
        const child = logger.child({ env: 'test', requestId: 'r-1' })
        child.info(
          { req: { method: 'GET', url: '/api/x' }, res: { status: 200 } },
          'Request completed'
        )
        child.warn('retry %d of %s', 2, 'three')
        child.error({ err: new TypeError('kaput') }, 'Unhandled error')
        child.debug('below the level')
      })
    })

    const logs = rec.logs()
    expect(logs.map(l => [l.severityText, l.body?.stringValue])).toEqual([
      ['INFO', 'Request completed'],
      ['WARN', 'retry 2 of three'],
      ['ERROR', 'Unhandled error'],
    ])
    expect(logs.every(l => l.traceId === traceId)).toBe(true)
    expect(attrs(logs[0].attributes)).toEqual({
      requestId: 'r-1',
      'req.method': 'GET',
      'req.url': '/api/x',
      'res.status': 200,
    })
    expect(attrs(logs[2].attributes)).toMatchObject({
      'exception.type': 'TypeError',
      'exception.message': 'kaput',
    })
  })

  it('an Error as the only argument is the message and the exception', () => {
    const record = fromPinoEvent({
      ts: '2026-01-01T00:00:00.000Z',
      messages: [new Error('alone')],
      bindings: [],
      level: { label: 'error', value: 50 },
    })
    expect(record).toMatchObject({
      severity: 'error',
      message: 'alone',
      time: Date.parse('2026-01-01T00:00:00.000Z'),
      attributes: { 'exception.message': 'alone' },
    })
  })

  it('an ORM error logged through pino loses its params line', () => {
    const error = new Error('Failed query: select $1\nparams: sk_live_pino_probe_3141')
    const record = fromPinoEvent({ ts: 0, messages: [{ err: error }, 'query failed'], bindings: [], level: { label: 'error', value: 50 } })
    expect(record.attributes['exception.message']).toBe('Failed query: select $1')
    expect(JSON.stringify(record)).not.toContain('sk_live_pino_probe_3141')
  })

  it('does nothing for a disabled instance and never throws', () => {
    const transmit = pinoTransmit(createHouston(null))
    expect(() =>
      transmit.send('info', {
        ts: 0,
        messages: ['x'],
        bindings: [],
        level: { label: 'info', value: 30 },
      })
    ).not.toThrow()
    const broken = pinoTransmit(() => {
      throw new Error('no instance')
    })
    expect(() =>
      broken.send('info', {
        ts: 0,
        messages: ['x'],
        bindings: [],
        level: { label: 'info', value: 30 },
      })
    ).not.toThrow()
  })
})

describe('pinoStream (pino for Node)', () => {
  it('maps JSON lines from the real Node build: severity, msg, time, bindings and fields, err', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const logger = pino({ level: 'trace' }, pinoStream(houston))
    await houston.run(() => {
      const child = logger.child({ requestId: 'r-1' })
      child.trace('tracing')
      child.info({ req: { method: 'GET' }, attempt: 2 }, 'Request completed')
      child.warn('retry %d of %s', 2, 'three')
      child.error({ err: new TypeError('kaput') }, 'Unhandled error')
      child.fatal(new RangeError('alone'))
    })
    const logs = rec.logs()
    expect(logs.map((l) => [l.severityText, l.body?.stringValue])).toEqual([
      ['TRACE', 'tracing'],
      ['INFO', 'Request completed'],
      ['WARN', 'retry 2 of three'],
      ['ERROR', 'Unhandled error'],
      ['FATAL', 'alone'],
    ])
    expect(attrs(logs[1].attributes)).toEqual({ requestId: 'r-1', 'req.method': 'GET', attempt: 2 })
    expect(attrs(logs[3].attributes)).toMatchObject({ 'exception.type': 'TypeError', 'exception.message': 'kaput' })
    expect(attrs(logs[3].attributes)['exception.stacktrace']).toContain('TypeError')
    expect(logs[1].timeUnixNano).toMatch(/^\d{19}$/)
    // pid and hostname are the same on every line: left out by default
    expect(attrs(logs[1].attributes).pid).toBeUndefined()
    expect(attrs(logs[1].attributes).hostname).toBeUndefined()
  })

  it('correlates with the active span, also through pino.multistream next to an async destination', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const sink = new Writable({ write: (_chunk, _enc, done) => setTimeout(done, 1) })
    const logger = pino({ level: 'info' }, pino.multistream([{ stream: sink }, { level: 'info', stream: pinoStream(houston) }]))
    let traceId = ''
    let spanId = ''
    await houston.run(async () => {
      await houston.span('request', async (span) => {
        traceId = span.traceId
        spanId = span.spanId
        await new Promise((resolve) => setTimeout(resolve, 1))
        logger.info('after an await')
      })
      logger.info('outside the span')
    })
    const [inside, outside] = rec.logs()
    expect(inside).toMatchObject({ traceId, spanId })
    expect(outside.traceId).toBeUndefined()
  })

  it('drops lines below its level, by pino level label or number', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const byLabel = pino({ level: 'debug' }, pinoStream(houston, { level: 'warn' }))
    const byNumber = pino({ level: 'debug' }, pinoStream(houston, { level: 50 }))
    await houston.run(() => {
      byLabel.info('dropped')
      byLabel.warn('kept warn')
      byNumber.warn('dropped too')
      byNumber.error('kept error')
    })
    expect(rec.logs().map((l) => l.body?.stringValue)).toEqual(['kept warn', 'kept error'])
  })

  it('omit replaces the default list; messageKey and ISO times are honoured', () => {
    const record = fromPinoLine('{"level":30,"time":"2026-01-01T00:00:00.000Z","message":"hi","pid":1,"env":"test"}', new Set(['env']), 'message')
    expect(record).toEqual({ severity: 'info', message: 'hi', attributes: { pid: 1 }, time: Date.parse('2026-01-01T00:00:00.000Z') })
  })

  it('keeps bound values out: an ORM error’s params line and its params property never leave', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const logger = pino({}, pinoStream(houston))
    const error = Object.assign(new Error('Failed query: select $1\nparams: sk_live_pino_node_2718'), { params: ['sk_live_pino_node_2718'] })
    await houston.run(() => {
      logger.error({ err: error }, 'query failed')
      logger.error(error)
    })
    const logs = rec.logs()
    expect(attrs(logs[0].attributes)['exception.message']).toBe('Failed query: select $1')
    expect(logs[1].body?.stringValue).toBe('Failed query: select $1')
    expect(JSON.stringify(rec.posts)).not.toContain('sk_live_pino_node_2718')
  })

  it('ignores what is not a JSON object line and never throws', () => {
    expect(fromPinoLine('not json')).toBeNull()
    expect(fromPinoLine('[1,2]')).toBeNull()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: recordingFetch().fetchImpl })
    expect(pinoStream(houston).write('garbage\n')).toBe(true)
    expect(pinoStream(() => { throw new Error('no instance') }).write('{"level":30}\n')).toBe(true)
  })

  it('does nothing for a disabled instance', () => {
    const spy = vi.spyOn(JSON, 'parse')
    expect(pinoStream(createHouston(null)).write('{"level":30,"msg":"x"}\n')).toBe(true)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
