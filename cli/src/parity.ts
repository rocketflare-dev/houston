// The CLI parity check: every route of the real app has a command (cli/src/routes.ts), and every command named there
// exists. And that every command is an MCP tool with the same arguments, and every tool a command (cli/src/tools.ts).
// Pure: the test and scripts/cli-parity.ts hand it the app's routes, the command tree and the tools.
import type { CommandShape } from './program.ts'
import { NO_COMMAND, ROUTE_COMMANDS } from './routes.ts'
import { CLI_ONLY_OPTIONS, COMMAND_TOOLS, NO_TOOL } from './tools.ts'

export type HonoRoute = { method: string; path: string }

/** `METHOD /path` for each real route under /api or /v1. Hono lists middleware (`use`) as method ALL: those are skipped. */
export function appRoutes(routes: readonly HonoRoute[]): string[] {
  const out = new Set<string>()
  for (const r of routes) if (r.method !== 'ALL' && /^\/(api|v1)\//.test(r.path)) out.add(`${r.method} ${r.path}`)
  return [...out].sort()
}

export type Gaps = {
  /** routes in the app with no entry in either list */
  missing: string[]
  /** entries for routes the app no longer has */
  stale: string[]
  /** entries whose command isn't in the CLI */
  unknownCommands: { route: string; command: string }[]
  /** routes listed both with a command and as having none */
  both: string[]
}

export function parityGaps(routes: readonly string[], commands: ReadonlySet<string>, mapped: Record<string, string> = ROUTE_COMMANDS, none: Record<string, string> = NO_COMMAND): Gaps {
  const have = new Set(routes)
  return {
    missing: routes.filter((r) => !(r in mapped) && !(r in none)),
    stale: [...Object.keys(mapped), ...Object.keys(none)].filter((r) => !have.has(r)),
    unknownCommands: Object.entries(mapped)
      .filter(([, c]) => !commands.has(c))
      .map(([route, command]) => ({ route, command })),
    both: Object.keys(mapped).filter((r) => r in none),
  }
}

export const hasGaps = (g: Gaps) => !!(g.missing.length || g.stale.length || g.unknownCommands.length || g.both.length)

export function formatGaps(g: Gaps): string {
  const lines: string[] = ['CLI parity: every API route ships with its CLI command in the same change (cli/src/routes.ts).']
  for (const r of g.missing) lines.push(`  missing: ${r} has no CLI command. Add one under cli/src/commands/ and map it in ROUTE_COMMANDS (or, for a browser-only route, NO_COMMAND with the reason).`)
  for (const r of g.stale) lines.push(`  stale: ${r} is in cli/src/routes.ts but not in the app. Remove or rename the entry.`)
  for (const u of g.unknownCommands) lines.push(`  unknown command: ${u.route} maps to "houston ${u.command}", which the CLI doesn't have.`)
  for (const r of g.both) lines.push(`  both: ${r} is in ROUTE_COMMANDS and NO_COMMAND. Pick one.`)
  return lines.join('\n')
}

// --- commands and MCP tools ---

/** `args`: the argument names of the tool's input. */
export type ToolShape = { name: string; args: readonly string[] }
export type ToolLists = { tools: Record<string, string | readonly string[]>; none: Record<string, string>; cliOnly: Record<string, string> }
export type ToolGaps = {
  /** commands in neither list */
  missing: string[]
  /** tools no command maps to */
  orphans: string[]
  /** entries for commands the CLI doesn't have */
  stale: string[]
  /** mappings to tools the server doesn't have */
  unknownTools: { command: string; tool: string }[]
  /** commands listed both with a tool and as having none */
  both: string[]
  /** a command's flag or argument its tool lacks */
  missingArgs: { command: string; option: string; tool: string; arg: string }[]
  /** a tool's argument with no flag or argument behind it */
  extraArgs: { command: string; tool: string; arg: string }[]
  /** CLI_ONLY_OPTIONS entries that exempt nothing */
  staleOptions: string[]
}

const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase()
/** `traceId` → trace_id, `fn[:field]` → fn. */
const argName = (name: string) => snake(/^[\w-]+/.exec(name)?.[0] ?? name)
/** `--all-projects` → all_projects; `--no-logs` → logs where there is a `--logs` too (the tool's boolean is both), else no_logs. */
const flagName = (flag: string, all: readonly string[]) => {
  const name = flag.replace(/^--/, '')
  return snake(name.startsWith('no-') && all.includes(`--${name.slice(3)}`) ? name.slice(3) : name)
}
/** The CLI's global flags, once for every command: only --project means something to a tool. */
const GLOBAL_ARGS = ['project']

export function toolGaps(
  commands: ReadonlyMap<string, CommandShape>,
  tools: readonly ToolShape[],
  { tools: mapped, none, cliOnly }: ToolLists = { tools: COMMAND_TOOLS, none: NO_TOOL, cliOnly: CLI_ONLY_OPTIONS },
): ToolGaps {
  const byName = new Map(tools.map((t) => [t.name, t]))
  const toolsOf = (command: string) => (Object.hasOwn(mapped, command) ? [mapped[command]].flat() : [])
  const taken = new Set(Object.keys(mapped).flatMap(toolsOf))
  const g: ToolGaps = {
    missing: [...commands.keys()].filter((c) => !Object.hasOwn(mapped, c) && !Object.hasOwn(none, c)),
    orphans: tools.map((t) => t.name).filter((t) => !taken.has(t)),
    stale: [...Object.keys(mapped), ...Object.keys(none)].filter((c) => !commands.has(c)),
    unknownTools: Object.keys(mapped).flatMap((command) => toolsOf(command).filter((t) => !byName.has(t)).map((tool) => ({ command, tool }))),
    both: Object.keys(mapped).filter((c) => Object.hasOwn(none, c)),
    missingArgs: [],
    extraArgs: [],
    staleOptions: [],
  }
  const exempted = new Set<string>()
  for (const [command, shape] of commands) {
    const own = toolsOf(command).flatMap((t) => byName.get(t) ?? [])
    if (!own.length) continue
    const has = new Set(own.flatMap((t) => t.args))
    const wants = [...shape.args.map((a) => ({ option: `<${a}>`, arg: argName(a) })), ...shape.flags.map((f) => ({ option: f, arg: flagName(f, shape.flags) }))]
    for (const { option, arg } of wants) {
      if (has.has(arg)) continue
      const key = [`${command} ${option}`, option].find((k) => Object.hasOwn(cliOnly, k))
      if (key) exempted.add(key)
      else g.missingArgs.push({ command, option, tool: own.map((t) => t.name).join(' or '), arg })
    }
    const known = new Set([...GLOBAL_ARGS, ...wants.map((w) => w.arg)])
    for (const t of own) for (const arg of t.args) if (!known.has(arg)) g.extraArgs.push({ command, tool: t.name, arg })
  }
  g.staleOptions = Object.keys(cliOnly).filter((k) => !exempted.has(k))
  return g
}

export const hasToolGaps = (g: ToolGaps) => Object.values(g).some((list) => list.length > 0)

export function formatToolGaps(g: ToolGaps): string {
  const lines: string[] = ['MCP parity: every CLI command ships with its MCP tool in the same change, and every tool with its command (cli/src/tools.ts).']
  const list = (title: string, items: string[]) => {
    if (items.length) lines.push(title, ...items.map((i) => `  ${i}`))
  }
  list('Commands without a tool. Add the tool in worker/lib/mcp/tools/ (same request as the command: share the code in shared/) and name it in COMMAND_TOOLS, or give the reason in NO_TOOL:', g.missing)
  list('Tools without a command. Add the command in cli/src/commands/ (and its route in cli/src/routes.ts) and name the tool in COMMAND_TOOLS:', g.orphans)
  list('Flags or arguments the tool lacks. Add the argument to its input, or give the reason in CLI_ONLY_OPTIONS:', g.missingArgs.map((x) => `${x.command} ${x.option}: ${x.tool} has no ${x.arg}`))
  list('Tool arguments the command lacks. Add the flag to the command, or drop the argument:', g.extraArgs.map((x) => `${x.tool} ${x.arg}: \`${x.command}\` has no such flag or argument`))
  list('Mapped to a tool that doesn’t exist in worker/lib/mcp/tools/ (add it, or fix COMMAND_TOOLS):', g.unknownTools.map((x) => `${x.command} → ${x.tool}`))
  list('Entries for commands the CLI doesn’t have (remove or rename them):', g.stale)
  list('In both COMMAND_TOOLS and NO_TOOL (keep one):', g.both)
  list('CLI_ONLY_OPTIONS entries that exempt nothing (remove them):', g.staleOptions)
  return lines.join('\n')
}
