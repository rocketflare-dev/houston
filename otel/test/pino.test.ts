/**
 * The pino adapter through pino's real browser build (the one a Worker bundle gets): levels map to
 * severities, child bindings and the merge object become attributes, `err` becomes `exception.*`,
 * printf arguments are substituted, and lines are correlated with the active span. Below the
 * logger's level nothing is sent.
 */
// @ts-expect-error pino's browser build has no type declarations of its own.
import pinoBrowser from 'pino/browser.js'
import { describe, expect, it } from 'vitest'
import { createHouston } from '../src/index.ts'
import { fromPinoEvent, pinoTransmit } from '../src/pino.ts'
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
    expect(logs.map(l => [l.severityText, l.body.stringValue])).toEqual([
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
