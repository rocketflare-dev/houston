// The command tree, built without side effects: cli.ts parses argv with it, and the parity test walks it.
import { Command } from 'commander'
import { registerAdmin } from './commands/admin.ts'
import { registerAuth } from './commands/auth.ts'
import { registerConnections } from './commands/connections.ts'
import { registerCube } from './commands/cube.ts'
import { registerDashboards } from './commands/dashboards.ts'
import { registerDb } from './commands/db.ts'
import { registerDeploy } from './commands/deploy.ts'
import { registerIssues } from './commands/issues.ts'
import { registerLlm } from './commands/llm.ts'
import { registerPrices } from './commands/prices.ts'
import { registerMonitors } from './commands/monitors.ts'
import { registerOverview } from './commands/overview.ts'
import { registerSearch } from './commands/search.ts'
import { registerSend } from './commands/send.ts'
import { registerTail } from './commands/tail.ts'
import { VERSION } from './version.ts'

export function buildProgram(): Command {
  const program = new Command()
    .name('houston')
    .description('houston from the command line: search logs and traces, tail live, manage monitors')
    .version(VERSION)
    .option('--json', 'machine output: the API’s JSON (NDJSON for tail); errors as JSON on stderr')
    .option('--project <slug>', 'project slug or id (default: HOUSTON_PROJECT, then the profile’s)')
    .option('--profile <name>', 'saved profile (default: HOUSTON_PROFILE, then the current one)')
    .showHelpAfterError()
    .addHelpText(
      'after',
      `
Filters: field=value  field!=value  field>n  field>=n  field<n  field<=n  field~text  field^prefix  field?  field!?
         a,b lists (in / not in), "quoted" values, duration_ns>250ms, attr.<key> and res.<key> fields.
Time:    --since 15m (default) or --from/--to (ISO, epoch ms, or 2h ago). Search lags 1-2 min; tail is live.
Env:     HOUSTON_URL HOUSTON_TOKEN HOUSTON_PROJECT HOUSTON_PROFILE HOUSTON_CONFIG HOUSTON_INGEST_KEY
Exit:    0 ok · 1 error · 2 not signed in · 3 not found · 4 invalid input · 5 server unavailable`,
    )
  registerAuth(program)
  registerAdmin(program)
  registerConnections(program)
  registerOverview(program)
  registerSearch(program)
  registerDb(program)
  registerLlm(program)
  registerPrices(program)
  registerTail(program)
  registerIssues(program)
  registerMonitors(program)
  registerCube(program)
  registerDashboards(program)
  registerSend(program)
  registerDeploy(program)
  return program
}

/** Every command's full name (`monitors list`), for the route manifest's check. */
export function commandNames(program: Command): Set<string> {
  const out = new Set<string>()
  const walk = (c: Command, prefix: string[]) => {
    for (const sub of c.commands) {
      const path = [...prefix, sub.name()]
      out.add(path.join(' '))
      walk(sub, path)
    }
  }
  walk(program, [])
  return out
}

/** What a runnable command takes: its arguments' names, and its own flags (`--no-cache`) without the global ones. */
export type CommandShape = { args: string[]; flags: string[] }

/** Every command that does something, by full name (not a bare group like `monitors`), for the MCP tools' check. */
export function commandShapes(program: Command): Map<string, CommandShape> {
  const out = new Map<string, CommandShape>()
  const walk = (c: Command, prefix: string[]) => {
    for (const sub of c.commands) {
      const path = [...prefix, sub.name()]
      const runs = !sub.commands.length || !!(sub as Command & { _actionHandler?: unknown })._actionHandler
      if (runs) out.set(path.join(' '), { args: sub.registeredArguments.map((a) => a.name()), flags: sub.options.map((o) => o.long ?? o.flags) })
      walk(sub, path)
    }
  }
  walk(program, [])
  return out
}
