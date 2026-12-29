// The rules, enforced: every route of the real app (/api/*, /v1/*) has a CLI command, every command an MCP tool with the
// same arguments, and every tool a command.
import { describe, expect, it } from 'vitest'
import { app } from '../../worker/index'
import { ingest } from '../../worker/ingest'
import { TOOLS } from '../../worker/lib/mcp/tools'
import { appRoutes, formatGaps, formatToolGaps, hasGaps, hasToolGaps, parityGaps, toolGaps, type ToolLists } from './parity.ts'
import { buildProgram, commandNames, commandShapes } from './program.ts'
import { COMMAND_TOOLS, NO_TOOL } from './tools.ts'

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

const shapes = commandShapes(buildProgram())
const tools = TOOLS.map((t) => ({ name: t.name, args: Object.keys(t.input.shape) }))

describe('MCP parity', () => {
  it('every command has a tool with its arguments, or a reason, and every tool a command', () => {
    const g = toolGaps(shapes, tools)
    expect(hasToolGaps(g), formatToolGaps(g)).toBe(false)
  })

  it('looks at commands that run, not at groups, and leaves out the global flags', () => {
    expect(shapes.has('monitors')).toBe(false)
    expect(shapes.get('events')?.args).toEqual(['name', 'filters'])
    expect(shapes.get('cube query')?.flags).toEqual(['--no-cache'])
  })

  it('names each tool after its command', () => {
    for (const [command, names] of Object.entries(COMMAND_TOOLS)) {
      const name = command.replace(/[ -]/g, '_')
      for (const t of [names].flat()) expect(t === name || t.startsWith(`${name}_`), `${command} → ${t}`).toBe(true)
    }
  })

  // a small CLI of its own: `find <traceId> --max-rows --[no-]logs --url`
  const cli = new Map([['find', { args: ['traceId'], flags: ['--max-rows', '--logs', '--no-logs', '--url'] }]])
  const find = { name: 'find', args: ['project', 'trace_id', 'max_rows', 'logs'] }
  const lists: ToolLists = { tools: { find: 'find' }, none: {}, cliOnly: { '--url': 'a link' } }
  const gaps = (commands = cli, server = [find], l: Partial<ToolLists> = {}) => toolGaps(commands, server, { ...lists, ...l })

  it('is content when names, flags and arguments agree', () => {
    expect(hasToolGaps(gaps())).toBe(false)
  })

  it('reports a new command without a tool, and a new tool without a command', () => {
    const a = gaps(new Map([...cli, ['shiny new', { args: [], flags: [] }]]))
    expect(a.missing).toEqual(['shiny new'])
    expect(formatToolGaps(a)).toMatch(/shiny new/)
    expect(formatToolGaps(a)).toMatch(/worker\/lib\/mcp\/tools/)
    const b = gaps(cli, [find, { name: 'lonely', args: [] }])
    expect(b.orphans).toEqual(['lonely'])
    expect(formatToolGaps(b)).toMatch(/lonely/)
    expect(formatToolGaps(b)).toMatch(/cli\/src\/commands/)
  })

  it('reports a flag or argument that only one of them has', () => {
    expect(gaps(cli, [{ name: 'find', args: ['trace_id', 'logs', 'depth'] }])).toMatchObject({
      missingArgs: [{ command: 'find', option: '--max-rows', arg: 'max_rows' }],
      extraArgs: [{ tool: 'find', arg: 'depth' }],
    })
    // two tools share a command's flags between them
    expect(hasToolGaps(gaps(cli, [{ name: 'find', args: ['trace_id'] }, { name: 'find_set', args: ['max_rows', 'logs'] }], { tools: { find: ['find', 'find_set'] } }))).toBe(false)
  })

  it('reports entries that are stale, double or exempt nothing', () => {
    const g = gaps(cli, [find], { tools: { find: 'find', gone: 'find', 'also gone': 'nope' }, none: { find: 'x', old: 'x' }, cliOnly: { '--url': 'a link', 'find --max-rows': 'x' } })
    expect(g.stale).toEqual(['gone', 'also gone', 'old'])
    expect(g.unknownTools).toEqual([{ command: 'also gone', tool: 'nope' }])
    expect(g.both).toEqual(['find'])
    expect(g.staleOptions).toEqual(['find --max-rows'])
  })

  it('gives a reason for every command without a tool', () => {
    for (const [command, reason] of Object.entries(NO_TOOL)) expect(reason, command).toBeTruthy()
  })
})
