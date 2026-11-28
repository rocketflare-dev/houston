import { describe, expect, it } from 'vitest'
import { partition, validator } from './validate.ts'
import { STREAMS, type StreamSchema } from './schema.ts'

const schema: StreamSchema = {
  fields: [
    { name: 'project_id', type: 'string', required: true },
    { name: 'ts', type: 'timestamp', required: true },
    { name: 'n', type: 'int32', required: false },
    { name: 'big', type: 'int64', required: false },
    { name: 'f', type: 'float64', required: false },
    { name: 'b', type: 'bool', required: false },
    { name: 'attributes', type: 'json', required: false },
  ],
}
const check = validator(schema)
const ok = { project_id: 'p1', ts: '2026-11-28T19:00:00.123Z' }

describe('validator', () => {
  it('accepts good rows', () => {
    expect(check(ok)).toBeNull()
    expect(check({ ...ok, ts: '2026-11-28T19:00:00Z', n: -5, big: 2 ** 50, f: 1.5, b: false, attributes: { a: [1] } })).toBeNull()
    expect(check({ ...ok, attributes: [{ a: 1 }] })).toBeNull()
  })

  it('refuses what Basin would drop or coerce', () => {
    const bad: Record<string, unknown>[] = [
      { ts: ok.ts }, // missing required
      { ...ok, ts: 'yesterday' },
      { ...ok, ts: Date.now() }, // epoch ms
      { ...ok, ts: '2026-11-28 19:00:00' }, // no T, no zone
      { ...ok, ts: '2026-11-28T19:00:00+01:00' }, // not Z
      { ...ok, ts: '2026-11-28T19:00:00.123456Z' }, // finer than ms (truncated)
      { ...ok, ts: '2026-13-40T19:00:00Z' },
      { ...ok, n: '200' }, // string number
      { ...ok, n: 1.5 },
      { ...ok, n: 2 ** 31 },
      { ...ok, big: 2 ** 60 },
      { ...ok, f: NaN },
      { ...ok, f: Infinity },
      { ...ok, b: 'true' },
      { ...ok, attributes: '{"a":1}' }, // stored double-encoded
      { ...ok, attributes: null },
      { ...ok, extra: 1 }, // unknown key
    ]
    for (const r of bad) expect(check(r), JSON.stringify(r)).not.toBeNull()
  })

  it('names the field', () => {
    expect(check({ ...ok, n: 'x' })).toMatch(/^n: /)
    expect(check({ ...ok, nope: 1 })).toMatch(/^nope: /)
  })

  it('counts rejects and keeps a few reasons', () => {
    const rows = [ok, { ...ok, n: 'x' }, ok, { ts: 'x' }, { ...ok, f: NaN }, { ...ok, b: 1 }]
    const r = partition(schema, rows)
    expect(r.valid).toHaveLength(2)
    expect(r.rejected).toBe(4)
    expect(r.reasons).toHaveLength(3)
  })

  it('the stream schemas only use types it knows, and all start with project_id and ts', () => {
    const known = new Set(['string', 'bool', 'int32', 'int64', 'float32', 'float64', 'timestamp', 'json'])
    for (const { schema } of Object.values(STREAMS)) {
      expect(schema.fields.slice(0, 2).map((f) => [f.name, f.required])).toEqual([['project_id', true], ['ts', true]])
      for (const f of schema.fields) expect(known.has(f.type), f.name).toBe(true)
      expect(new Set(schema.fields.map((f) => f.name)).size).toBe(schema.fields.length)
    }
  })
})
