// The CSP and security headers on every response. The Worker sets them on /api and /v1; static assets (the SPA)
// get the same from public/_headers, which security-headers.test.ts holds to this list.

export const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  // Vite inlines small font files as data: URLs
  "font-src 'self' data:",
  // same-origin fetches and the tail's WebSocket (CSP Level 3: 'self' covers ws:/wss: on the same host)
  "connect-src 'self'",
  // React style props and drizzle-cube's inline styles
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
}

/** The response with the headers set. A WebSocket upgrade (101) is passed through untouched. */
export function withSecurityHeaders(res: Response): Response {
  if (res.status === 101 || (res as Response & { webSocket?: unknown }).webSocket) return res
  const out = new Response(res.body, res)
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v)
  return out
}
