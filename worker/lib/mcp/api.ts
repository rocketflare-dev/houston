// houston's own API, called in process as the connected user: a tool goes through the same routes, checks, bounds and
// cost records as the CLI. The request is known by its identity (asMcp), so nothing sent over the network can pass for one.
import type { User } from '../../../shared/types'
import { asMcp } from '../../auth/session'
import { apiFailure, ToolError } from './errors'

export type Query = Record<string, string | undefined>
export type Api = {
  /** the server's address */
  url: string
  request<T = unknown>(method: string, path: string, o?: { query?: Query; body?: unknown; headers?: Record<string, string> }): Promise<T>
}

/** The app itself, handed in: importing it here would be a cycle. */
export type AppFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>

export const apiAs = (app: AppFetch, env: Env, ctx: ExecutionContext, url: string, user: User): Api => ({
  url,
  async request<T>(method: string, path: string, o: { query?: Query; body?: unknown; headers?: Record<string, string> } = {}) {
    const u = new URL(url + path)
    // an id of `..` would name another route
    if (u.pathname !== path) throw new ToolError('invalid_arguments', 'That id can’t be used.')
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) u.searchParams.set(k, v)
    const headers: Record<string, string> = { ...o.headers, accept: 'application/json', ...(o.body !== undefined && { 'content-type': 'application/json' }) }
    const res = await app(asMcp(new Request(u, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }), user), env, ctx)
    const body: unknown = await res.json().catch(() => undefined)
    if (!res.ok) throw apiFailure(res.status, body, method, path)
    return body as T
  },
})
