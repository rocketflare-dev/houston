// Workers Rate Limiting bindings (wrangler.jsonc `ratelimits`): AUTH_LIMIT per client IP on the public sign-in starts,
// INGEST_LIMIT per API key on /v1, ISSUES_LIMIT per project on issue flushes, MCP_LIMIT per client IP on the MCP server's token
// routes and per connection on its tool calls. A missing binding means no limit, with one warning per isolate.

export type Limiter = { limit(o: { key: string }): Promise<{ success: boolean }> }

/** Seconds a refused caller should wait: the bindings count over a 60 s period. */
export const RETRY_AFTER_S = 60

const warned = new Set<string>()

/**
 * false when `key` is over the limit. The binding counts `houston:<name>:<key>`: namespace ids are account-wide integers
 * another Worker may reuse, and a prefixed key keeps houston's counters its own. No binding, or one that throws, lets
 * the request through.
 */
export async function allowed(binding: Limiter | undefined, name: string, key: string): Promise<boolean> {
  if (!binding) {
    if (!warned.has(name)) {
      warned.add(name)
      console.warn(`${name} is not bound: no rate limit (wrangler.jsonc ratelimits)`)
    }
    return true
  }
  try {
    return (await binding.limit({ key: `houston:${name}:${key}` })).success
  } catch (e) {
    console.error(`${name}: limit check failed, letting the request through`, e)
    return true
  }
}

/** The caller's IP as Cloudflare saw it ('unknown' when absent: local dev, tests). */
export const clientIp = (req: Request) => req.headers.get('cf-connecting-ip') ?? 'unknown'

/** The 429 for a refused sign-in start (JSON API shape, `Retry-After`). */
export const authLimited = () =>
  Response.json(
    { error: 'rate_limited', message: 'Too many sign-in attempts from this address. Try again in a minute.', retryAfter: RETRY_AFTER_S },
    { status: 429, headers: { 'retry-after': String(RETRY_AFTER_S) } },
  )

/** AUTH_LIMIT for this request's IP: the 429 to answer, or null to go on. */
export const authLimit = async (env: Env, req: Request) => ((await allowed(env.AUTH_LIMIT, 'AUTH_LIMIT', clientIp(req))) ? null : authLimited())
