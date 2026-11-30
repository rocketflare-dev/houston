import { describe, expect, it } from 'vitest'
import worker from '../index'
import { SECURITY_HEADERS, withSecurityHeaders } from './security-headers'
import { testEnv } from './test-app'

// dynamic so the worker tsconfig (no node types) still typechecks this file
const fs = (await import('node:' + 'fs')) as { readFileSync(p: string, e: 'utf8'): string }

describe('security headers', () => {
  it('public/_headers gives static assets the same headers as the Worker', () => {
    const file = fs.readFileSync(new URL('../../public/_headers', (import.meta as unknown as { url: string }).url).pathname, 'utf8')
    const lines = file.split('\n').filter((l: string) => l && !l.startsWith('#'))
    expect(lines[0]).toBe('/*')
    const set = Object.fromEntries(lines.slice(1).map((l: string) => [l.trim().slice(0, l.trim().indexOf(':')), l.trim().slice(l.trim().indexOf(':') + 1).trim()]))
    expect(set).toEqual(SECURITY_HEADERS)
  })

  it('the policy loads nothing from elsewhere and can’t be framed', () => {
    const csp = SECURITY_HEADERS['Content-Security-Policy']
    for (const d of ["default-src 'self'", "img-src 'self' data:", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "form-action 'self'", "base-uri 'self'"]) expect(csp).toContain(d)
    expect(csp).not.toMatch(/https?:/)
  })

  it('the Worker sets them on API answers, errors included', async () => {
    const t = testEnv()
    const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext
    const res = await worker.fetch(new Request('http://localhost:5299/api/auth/me') as Parameters<typeof worker.fetch>[0], t.env, ctx)
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(k)).toBe(v)
    const missing = await worker.fetch(new Request('http://localhost:5299/api/nope') as Parameters<typeof worker.fetch>[0], t.env, ctx)
    expect(missing.headers.get('content-security-policy')).toBe(SECURITY_HEADERS['Content-Security-Policy'])
  })

  it('leaves a WebSocket upgrade untouched', () => {
    const res = { status: 101, headers: new Headers() } as Response
    expect(withSecurityHeaders(res)).toBe(res)
  })
})
