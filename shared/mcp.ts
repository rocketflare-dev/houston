// The MCP server's sign-in as the API, the SPA and the CLI see it (worker/lib/mcp/).

export const MCP_SCOPES = ['mcp:read', 'mcp:write'] as const
export type McpScope = (typeof MCP_SCOPES)[number]

/** `GET|PUT /api/admin/mcp`: the switch, and the URL a client connects to. */
export type McpSettings = { enabled: boolean; url: string }

/** An app connected to the MCP server as a user. */
export type Connection = {
  id: string
  /** what the client calls itself: its own claim */
  clientName: string
  /** the host its metadata document came from: the part that was checked */
  clientHost: string
  scopes: McpScope[]
  createdAt: number
  lastUsedAt: number
  /** when it ends unless used again: 30 days idle, 90 days at most */
  expiresAt: number
  revokedAt: number | null
  revokeReason: string | null
}

/** `GET /api/connections` */
export type ConnectionsResponse = { connections: Connection[]; server: McpSettings }

/** `GET /api/oauth/consent/:id`: what the consent page shows. */
export type ConsentRequest = {
  id: string
  clientName: string
  clientHost: string
  /** where the browser goes after the decision */
  redirectHost: string
  /** every address the client registered is on the user's own computer, so any program there could be asking */
  loopbackOnly: boolean
  scopes: McpScope[]
}

export const canWrite = (scopes: readonly McpScope[]) => scopes.includes('mcp:write')

export const connectionStatus = (c: Pick<Connection, 'revokedAt' | 'expiresAt'>, now: number): 'active' | 'expired' | 'revoked' =>
  c.revokedAt ? 'revoked' : c.expiresAt <= now ? 'expired' : 'active'
