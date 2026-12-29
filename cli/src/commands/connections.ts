// connections: the apps connected to the MCP server as you. mcp: the server's switch (admin).
import chalk from 'chalk'
import type { Command } from 'commander'
import { canWrite, connectionStatus, type ConnectionsResponse, type McpSettings } from '../../../shared/mcp.ts'
import { act, type Ctx } from '../context.ts'
import { day, fields, table } from '../output.ts'

const settings = (s: McpSettings) => fields([['server', s.enabled ? 'on' : 'off'], ['url', s.url]])

export function registerConnections(program: Command) {
  const connections = program.command('connections').description('apps connected to the MCP server as you')
  connections
    .command('list')
    .description('list your connected apps, and those that ended in the last 30 days')
    .action(
      act(async (ctx) => {
        const r = await ctx.api().request<ConnectionsResponse>('GET', '/api/connections')
        const now = Date.now()
        ctx.print(r, () =>
          table(r.connections, [
            { header: 'ID', value: (c) => c.id },
            { header: 'APP', value: (c) => c.clientName, max: 40 },
            { header: 'HOST', value: (c) => c.clientHost },
            { header: 'ACCESS', value: (c) => (canWrite(c.scopes) ? 'read and write' : 'read') },
            { header: 'CONNECTED', value: (c) => day(c.createdAt) },
            { header: 'LAST USED', value: (c) => day(c.lastUsedAt) },
            {
              header: 'STATUS',
              value: (c) => (connectionStatus(c, now) === 'active' ? `active until ${day(c.expiresAt)}` : connectionStatus(c, now)),
              style: (s, c) => (connectionStatus(c, now) === 'active' ? s : chalk.dim(s)),
            },
          ], 'No connected apps.'),
        )
        if (!r.server.enabled) ctx.note('The MCP server is turned off: connections work again when an admin turns it on.')
      }),
    )
  connections
    .command('revoke <id>')
    .description('disconnect one of your apps')
    .action(
      act(async (ctx, id: string) => {
        const r = await ctx.api().request('DELETE', `/api/connections/${encodeURIComponent(id)}`)
        ctx.print(r, () => `Revoked ${id}.`)
      }),
    )

  const mcp = program.command('mcp').description('the MCP server AI clients connect to (admin)')
  mcp
    .command('status')
    .description('whether it is on, and its URL')
    .action(
      act(async (ctx) => {
        const r = await ctx.api().request<McpSettings>('GET', '/api/admin/mcp')
        ctx.print(r, () => settings(r))
      }),
    )
  const turn = (enabled: boolean) =>
    act(async (ctx: Ctx) => {
      const r = await ctx.api().request<McpSettings>('PUT', '/api/admin/mcp', { body: { enabled } })
      ctx.print(r, () => settings(r))
    })
  mcp.command('enable').description('turn it on; connections made before work again').action(turn(true))
  mcp.command('disable').description('turn it off for everyone at once; connections are kept').action(turn(false))
}
