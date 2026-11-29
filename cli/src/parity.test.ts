// The rule, enforced: every route of the real app (/api/*, /v1/*) has a CLI command, and every command named exists.
import { describe, expect, it } from 'vitest'
import { app } from '../../worker/index'
import { ingest } from '../../worker/ingest'
import { appRoutes, formatGaps, hasGaps, parityGaps } from './parity.ts'
import { buildProgram, commandNames } from './program.ts'

const routes = appRoutes([...app.routes, ...ingest.routes])
const commands = commandNames(buildProgram())

describe('CLI parity', () => {
  it('finds the app’s routes (and skips middleware)', () => {
    expect(routes).toContain('GET /api/monitors/:id')
    expect(routes).toContain('POST /v1/:signal{logs|traces|metrics}')
    expect(routes.some((r) => r.startsWith('ALL '))).toBe(false)
  })

  it('every API route has a CLI command, or a reason it has none', () => {
    const g = parityGaps(routes, commands)
    expect(hasGaps(g), formatGaps(g)).toBe(false)
  })

  it('fails for a route without a command, a stale entry and a command that doesn’t exist', () => {
    const g = parityGaps([...routes, 'GET /api/new-thing'], commands, { 'GET /api/gone': 'logs', 'POST /api/query': 'nope' })
    expect(g.missing).toContain('GET /api/new-thing')
    expect(g.stale).toContain('GET /api/gone')
    expect(g.unknownCommands).toContainEqual({ route: 'POST /api/query', command: 'nope' })
    expect(formatGaps(g)).toContain('GET /api/new-thing')
  })
})
