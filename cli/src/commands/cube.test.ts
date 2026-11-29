import { describe, expect, it } from 'vitest'
import { CliError } from '../errors.ts'
import { readQuery, resultColumns } from './cube.ts'

describe('readQuery', () => {
  it('reads inline JSON and @file', async () => {
    expect(await readQuery('{"measures":["Logs.count"]}')).toEqual({ measures: ['Logs.count'] })
    expect(await readQuery('@q.json', async (p) => (p === 'q.json' ? '{"limit":5}' : ''))).toEqual({ limit: 5 })
  })

  it('refuses what is not a JSON object', async () => {
    await expect(readQuery('nope')).rejects.toBeInstanceOf(CliError)
    await expect(readQuery('[1]')).rejects.toBeInstanceOf(CliError)
  })
})

describe('resultColumns', () => {
  it('orders dimensions, time dimensions, then measures, matching granularity keys', () => {
    const r = {
      data: [{ 'Spans.count': 1, 'Spans.ts.hour': 'x', 'Spans.service': 'api' }],
      annotation: { measures: { 'Spans.count': {} }, dimensions: { 'Spans.service': {} }, timeDimensions: { 'Spans.ts': {} } },
    }
    expect(resultColumns(r)).toEqual(['Spans.service', 'Spans.ts.hour', 'Spans.count'])
  })

  it('falls back to the first row’s keys', () => {
    expect(resultColumns({ data: [{ a: 1, b: 2 }] })).toEqual(['a', 'b'])
  })
})
