// tables.ts is written by hand: it must match the stream schemas (shared/otlp/schema.ts STREAMS), so a new stream
// version can't leave the cubes reading columns that aren't there, or with the wrong types.
import { describe, expect, it } from 'vitest'
import { getTableColumns } from 'drizzle-orm'
import { STREAMS, type FieldType } from '../../../shared/otlp/schema'
import { tables } from './tables'

/** The drizzle column type each stream field type is declared as (json arrives as text). */
const DRIZZLE: Record<FieldType, string> = {
  string: 'PgText',
  bool: 'PgBoolean',
  int32: 'PgInteger',
  int64: 'PgBigInt53',
  float32: 'PgDoublePrecision',
  float64: 'PgDoublePrecision',
  timestamp: 'PgTimestampString',
  json: 'PgText',
}

const t = tables('houston')
const pairs = [
  ['logs', t.logs, STREAMS.logs],
  ['spans', t.spans, STREAMS.traces],
  ['metrics', t.metrics, STREAMS.metrics],
] as const

describe('tables', () => {
  for (const [name, table, stream] of pairs) {
    const cols = Object.values(getTableColumns(table))
    it(`${name}: one column per stream field, plus __ingest_ts`, () => {
      expect(cols.map((c) => c.name).sort()).toEqual([...stream.schema.fields.map((f) => f.name), '__ingest_ts'].sort())
    })
    it(`${name}: each column's type and nullability follow the stream field`, () => {
      for (const f of stream.schema.fields) {
        const c = cols.find((x) => x.name === f.name)!
        expect({ name: f.name, type: c.columnType, notNull: c.notNull }).toEqual({ name: f.name, type: DRIZZLE[f.type], notNull: f.required })
      }
    })
  }
  it('names the stream tables', () => {
    for (const [, table, stream] of pairs) expect((table as unknown as Record<symbol, string>)[Symbol.for('drizzle:Name')]).toBe(stream.name)
  })
})
