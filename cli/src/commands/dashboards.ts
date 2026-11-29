// dashboards and notebooks: list (Mine and Others, with Scope and Owner), get, create, update, delete; dashboards also
// reset (a builtin back to its shipped config). Scope: --project <p> (that project only) or --cross (every project);
// on list they filter. The config is drizzle-cube JSON: inline, @file or - (stdin).
import type { Command } from 'commander'
import chalk from 'chalk'
import { ownerLabel, type CubeItem, type CubeItemSummary, type OwnedLists } from '../../../shared/cube-items.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { day, fields, table } from '../output.ts'
import { readQuery } from './cube.ts'
import { registerNotebookAsk } from './notebook.ts'

type Kind = { cmd: 'dashboards' | 'notebooks'; one: 'dashboard' | 'notebook'; path: string; page: string }
const KINDS: Kind[] = [
  { cmd: 'dashboards', one: 'dashboard', path: '/api/dashboards', page: '/dashboards' },
  { cmd: 'notebooks', one: 'notebook', path: '/api/notebooks', page: '/notebooks' },
]

const enc = encodeURIComponent
export const scopeLabel = (i: Pick<CubeItemSummary, 'project'>) => (i.project ? i.project.slug : 'all projects')

/** --project / --cross → the body's projectId (undefined: unchanged). Both is an error. */
export function scopeBody(ctx: Pick<Ctx, 'flags'>, o: { cross?: boolean }): { projectId?: string | null } {
  if (o.cross && ctx.flags.project) throw new CliError('Give --project or --cross, not both.', { exitCode: EXIT.invalid })
  if (o.cross) return { projectId: null }
  if (ctx.flags.project) return { projectId: ctx.flags.project }
  return {}
}

/** The list's query string: scope (--project: that project's items; --cross: cross-project only) and owner. */
export function listQuery(ctx: Pick<Ctx, 'flags'>, o: { mine?: boolean; others?: boolean; cross?: boolean }): Record<string, string> {
  if (o.mine && o.others) throw new CliError('Give --mine or --others, not both.', { exitCode: EXIT.invalid })
  const s = scopeBody(ctx, o)
  const q: Record<string, string> = {}
  if (s.projectId) Object.assign(q, { scope: 'project', project: s.projectId })
  else if (s.projectId === null) q.scope = 'cross'
  if (o.mine) q.owner = 'me'
  if (o.others) q.owner = 'others'
  return q
}

const rows = (items: CubeItemSummary[], empty: string) =>
  table(
    items,
    [
      { header: 'ID', value: (i) => i.id },
      { header: 'NAME', value: (i) => (i.builtin ? `${i.name} (default)` : i.name), max: 40 },
      { header: 'SCOPE', value: (i) => scopeLabel(i) },
      { header: 'OWNER', value: (i) => ownerLabel(i) },
      { header: 'UPDATED', value: (i) => day(i.updatedAt) },
    ],
    empty,
  )

function register(program: Command, k: Kind) {
  const group = program.command(k.cmd).description(`${k.cmd} (shared by everyone; scope: one project, or --cross for every project)`)
  const link = (ctx: Ctx, id: string) => `${ctx.cfg.url}${k.page}/${id}`

  group
    .command('list')
    .description(`list ${k.cmd} in two sections, Mine and Others (--project <p>: that project's; --cross: cross-project only)`)
    .option('--mine', 'only yours')
    .option('--others', 'only other people’s (and houston’s)')
    .option('--cross', 'only cross-project ones')
    .action(
      act(async (ctx, o: { mine?: boolean; others?: boolean; cross?: boolean }) => {
        const r = await ctx.api().request<OwnedLists<CubeItemSummary>>('GET', k.path, { query: listQuery(ctx, o) })
        ctx.print(r, () => {
          const parts: string[] = []
          if (!o.others) parts.push(`${chalk.bold('Mine')}\n${rows(r.mine, `No ${k.cmd} of yours.`)}`)
          if (!o.mine) parts.push(`${chalk.bold('Others')}\n${rows(r.others, `No ${k.cmd} by others.`)}`)
          return parts.join('\n\n')
        })
      }),
    )

  group
    .command('get <id>')
    .description(`one ${k.one} with its config (the config is JSON under --json, or with --config)`)
    .option('--config', 'print the config JSON only')
    .action(
      act(async (ctx, id: string, o: { config?: boolean }) => {
        const r = await ctx.api().request<Record<string, CubeItem>>('GET', `${k.path}/${enc(id)}`)
        const i = r[k.one]
        if (o.config && !ctx.json) return ctx.print(r, () => JSON.stringify(i.config, null, 2))
        ctx.print(r, () =>
          fields([
            ['id', i.id],
            ['name', i.name],
            ['description', i.description],
            ['scope', scopeLabel(i)],
            ['owner', ownerLabel(i)],
            ['builtin', i.builtin],
            ['updated', day(i.updatedAt)],
            ['open', link(ctx, i.id)],
          ]),
        )
      }),
    )

  const body = async (o: { name?: string; description?: string; config?: string }) => ({
    ...(o.name !== undefined && { name: o.name }),
    ...(o.description !== undefined && { description: o.description }),
    ...(o.config !== undefined && { config: await readQuery(o.config) }),
  })

  group
    .command('create')
    .description(`create a ${k.one}: --name, and --project <p> or --cross (default: cross-project)`)
    .requiredOption('--name <name>', 'its name')
    .option('--description <text>', 'a line on what it shows')
    .option('--config <json|@file|->', `the drizzle-cube ${k.one} config (default: empty${k.one === 'dashboard' ? ', last 24 h' : ''})`)
    .option('--cross', 'every project (the default)')
    .action(
      act(async (ctx, o: { name: string; description?: string; config?: string; cross?: boolean }) => {
        const r = await ctx.api().request<Record<string, CubeItem>>('POST', k.path, { body: { ...(await body(o)), ...scopeBody(ctx, o) } })
        const i = r[k.one]
        ctx.print(r, () => `Created "${i.name}" (${i.id}), ${scopeLabel(i)}: ${link(ctx, i.id)}`)
      }),
    )

  group
    .command('update <id>')
    .description(`change a ${k.one}'s name, description, config or scope (--project <p> or --cross)`)
    .option('--name <name>', 'new name')
    .option('--description <text>', 'new description')
    .option('--config <json|@file|->', 'replace the config')
    .option('--cross', 'make it cross-project')
    .action(
      act(async (ctx, id: string, o: { name?: string; description?: string; config?: string; cross?: boolean }) => {
        const b = { ...(await body(o)), ...scopeBody(ctx, o) }
        if (!Object.keys(b).length) throw new CliError('Nothing to change.', { exitCode: EXIT.invalid, hint: 'Give --name, --description, --config, --project or --cross.' })
        const r = await ctx.api().request<Record<string, CubeItem>>('PATCH', `${k.path}/${enc(id)}`, { body: b })
        ctx.print(r, () => `Updated "${r[k.one].name}", ${scopeLabel(r[k.one])}.`)
      }),
    )

  group
    .command('delete <id>')
    .description(`delete a ${k.one}${k.one === 'dashboard' ? ' (houston’s own can only be reset)' : ''}`)
    .action(act(async (ctx, id: string) => ctx.print(await ctx.api().request('DELETE', `${k.path}/${enc(id)}`), () => `Deleted ${id}.`)))

  return group
}

export function registerDashboards(program: Command) {
  const [dash, notebooks] = KINDS.map((k) => register(program, k))
  // `houston notebook ask` reads better than `notebooks ask`; both work
  registerNotebookAsk(notebooks.alias('notebook'))
  dash
    .command('reset <id>')
    .description('put houston’s own dashboard (Houston overview) back as shipped')
    .action(
      act(async (ctx, id: string) => {
        const r = await ctx.api().request<{ dashboard: CubeItem }>('POST', `/api/dashboards/${enc(id)}/reset`)
        ctx.print(r, () => `Reset "${r.dashboard.name}".`)
      }),
    )
}
