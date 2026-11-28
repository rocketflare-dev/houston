// Synthetic log rows shaped like flattened OTLP logs (the logs_v1 hot columns).

export type LogRow = {
  project_id: string
  ts: string
  service: string
  severity: string
  body: string
  trace_id: string | null
  span_id: string | null
  http_method: string | null
  http_route: string | null
  http_status: number | null
  env: string
  resource: Record<string, unknown>
  attributes: Record<string, unknown>
}

// mulberry32: small seeded PRNG so runs are repeatable
export function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// project weights: one big, one medium, one small tenant
export const PROJECTS = [
  { id: 'p_alpha', weight: 0.6, services: ['api', 'web', 'worker-jobs', 'auth', 'billing', 'search'] },
  { id: 'p_beta', weight: 0.3, services: ['gateway', 'orders', 'inventory', 'notifier'] },
  { id: 'p_gamma', weight: 0.1, services: ['site', 'cron'] },
]

const SEVERITIES: [string, number][] = [['DEBUG', 0.2], ['INFO', 0.6], ['WARN', 0.12], ['ERROR', 0.07], ['FATAL', 0.01]]
const ROUTES = ['/api/users/:id', '/api/orders', '/api/orders/:id', '/api/search', '/api/login', '/healthz', '/api/cart', '/api/items/:id']
const METHODS: [string, number][] = [['GET', 0.7], ['POST', 0.2], ['PUT', 0.05], ['DELETE', 0.05]]
const REGIONS = ['weur', 'enam', 'wnam', 'apac', 'eeur']
const AGENTS = ['Mozilla/5.0 (Macintosh)', 'Mozilla/5.0 (Windows NT 10.0)', 'curl/8.7.1', 'okhttp/4.12', 'Go-http-client/2.0']
const MESSAGES: Record<string, string[]> = {
  DEBUG: ['cache lookup', 'parsed request body', 'resolved config', 'query plan chosen'],
  INFO: ['request completed', 'user signed in', 'job finished', 'order created', 'email queued'],
  WARN: ['slow query', 'retrying upstream call', 'rate limit near', 'deprecated field used'],
  ERROR: ['upstream timeout', 'payment declined', 'database error', 'unhandled exception', 'validation failed'],
  FATAL: ['out of memory', 'cannot connect to database'],
}

export function generator(seed: number) {
  const r = rng(seed)
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]
  const weighted = <T>(xs: [T, number][]) => {
    let x = r()
    for (const [v, w] of xs) if ((x -= w) <= 0) return v
    return xs[xs.length - 1][0]
  }
  const hex = (n: number) => {
    let s = ''
    for (let i = 0; i < n; i++) s += Math.floor(r() * 16).toString(16)
    return s
  }

  return function row(tsMs: number): LogRow {
    const project = weighted(PROJECTS.map(p => [p, p.weight] as [typeof p, number]))
    const service = pick(project.services)
    const severity = weighted(SEVERITIES)
    const isHttp = r() < 0.6
    const traced = r() < 0.8
    const status = !isHttp ? null : severity === 'ERROR' || severity === 'FATAL' ? pick([500, 502, 503, 504]) : severity === 'WARN' ? pick([400, 401, 404, 429]) : pick([200, 200, 200, 201, 204, 304])
    const route = isHttp ? pick(ROUTES) : null
    const attrs: Record<string, unknown> = {
      'user.id': `u_${Math.floor(r() * 5000)}`,
      region: pick(REGIONS),
      duration_ms: Math.round(r() * r() * 2000),
    }
    if (isHttp) {
      attrs['http.user_agent'] = pick(AGENTS)
      attrs['cache.hit'] = r() < 0.4
    }
    if (r() < 0.3) attrs['db.statement'] = pick(['SELECT * FROM users WHERE id = ?', 'UPDATE orders SET status = ? WHERE id = ?', 'INSERT INTO events VALUES (?)'])
    if (severity === 'ERROR' || severity === 'FATAL') {
      attrs['error.type'] = pick(['TimeoutError', 'TypeError', 'DatabaseError', 'PaymentError'])
      attrs['error.stack'] = `Error: ${pick(MESSAGES[severity])}\n    at handler (src/${service}.ts:${Math.floor(r() * 400)}:${Math.floor(r() * 40)})`
    }
    if (r() < 0.1) attrs['feature'] = { flag: pick(['new-checkout', 'search-v2', 'dark-mode']), variant: pick(['on', 'off']) }
    const body = `${pick(MESSAGES[severity])}${route ? ` ${route}` : ''}${status ? ` ${status}` : ''}`
    return {
      project_id: project.id,
      ts: new Date(tsMs).toISOString(),
      service,
      severity,
      body,
      trace_id: traced ? hex(32) : null,
      span_id: traced ? hex(16) : null,
      http_method: isHttp ? weighted(METHODS) : null,
      http_route: route,
      http_status: status,
      env: r() < 0.85 ? 'production' : 'staging',
      resource: {
        'service.name': service,
        'service.version': `1.${Math.floor(r() * 4)}.${Math.floor(r() * 10)}`,
        'host.name': `${service}-${hex(5)}`,
        'cloud.region': attrs.region,
      },
      attributes: attrs,
    }
  }
}
