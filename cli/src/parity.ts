// The CLI parity check: every route of the real app has a command (cli/src/routes.ts), and every command named there
// exists. Pure: the test and scripts/cli-parity.ts hand it the app's routes and the command tree's names.
import { NO_COMMAND, ROUTE_COMMANDS } from './routes.ts'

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
