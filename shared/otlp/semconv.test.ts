import { describe, expect, it } from 'vitest'
import { ALIASES, ATTRIBUTE_PROMOTED, RESOURCE_PROMOTED } from './semconv.ts'
import { STREAMS } from './schema.ts'
import { flatten } from './flatten.ts'
import { decodeRequest } from './decode.ts'

const cols = (s: keyof typeof STREAMS) => new Set(STREAMS[s].schema.fields.map((f) => f.name))

describe('promoted keys', () => {
  it('resource keys land in columns every stream has; attribute keys in the logs and spans columns', () => {
    for (const col of Object.keys(RESOURCE_PROMOTED)) for (const s of ['logs', 'traces', 'metrics'] as const) expect(cols(s).has(col), `${s}.${col}`).toBe(true)
    for (const col of Object.keys(ATTRIBUTE_PROMOTED)) for (const s of ['logs', 'traces'] as const) expect(cols(s).has(col), `${s}.${col}`).toBe(true)
  })

  it('every alias is a key flatten takes out of the json and puts in that column', () => {
    for (const [key, col] of Object.entries(ALIASES.attributes)) {
      const value = col === 'http_status' ? { intValue: '503' } : { stringValue: 'v' }
      const req = decodeRequest('logs', 'json', new TextEncoder().encode(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: '1795892400000000000', attributes: [{ key, value }] }] }] }] })))
      const [row] = flatten('logs', req, 'p', 0)
      expect(row[col], key).toBeDefined()
      expect((row.attributes as Record<string, unknown> | undefined)?.[key], key).toBeUndefined()
    }
    for (const [key, col] of Object.entries(ALIASES.resource)) {
      const req = decodeRequest('logs', 'json', new TextEncoder().encode(JSON.stringify({ resourceLogs: [{ resource: { attributes: [{ key, value: { stringValue: 'v' } }] }, scopeLogs: [{ logRecords: [{ timeUnixNano: '1795892400000000000' }] }] }] })))
      const [row] = flatten('logs', req, 'p', 0)
      expect(row[col], key).toBe('v')
      expect((row.resource as Record<string, unknown> | undefined)?.[key], key).toBeUndefined()
    }
  })
})
