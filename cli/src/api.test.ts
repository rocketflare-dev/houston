import { describe, expect, it } from 'vitest'
import { apiError } from './api.ts'
import { resolve } from './config.ts'
import { EXIT } from './errors.ts'

describe('apiError', () => {
  it('maps statuses to exit codes and codes to hints', () => {
    const e401 = apiError(401, { error: 'unauthorized' }, 'GET', '/api/projects')
    expect(e401.exitCode).toBe(EXIT.auth)
    expect(e401.hint).toMatch(/houston login/)
    expect(apiError(404, { error: 'not_found' }, 'GET', '/api/admin/users').message).toMatch(/admin/)
    expect(apiError(404, { error: 'project_not_found' }, 'POST', '/api/query').exitCode).toBe(EXIT.notFound)
    const e422 = apiError(422, { error: 'unanswerable', message: 'off topic' }, 'POST', '/api/query/ask')
    expect([e422.exitCode, e422.message]).toEqual([EXIT.invalid, expect.stringContaining('off topic')])
    const e503 = apiError(503, { error: 'not_configured', message: 'x' }, 'POST', '/api/query')
    expect([e503.exitCode, e503.message]).toEqual([EXIT.unavailable, expect.stringMatching(/Basin SQL/)])
    expect(apiError(400, { error: 'invalid_query', issues: [{ path: 'filters.0', message: 'bad' }] }, 'POST', '/api/query').message).toContain('filters.0: bad')
  })
})

describe('resolve', () => {
  const file = { current: 'a', profiles: { a: { url: 'https://a.example/', token: 'hsc_a', project: 'pa' }, b: { url: 'https://b.example', project: 'pb' } } }
  it('takes the current profile, then env, then flags', () => {
    expect(resolve(file, 'f', {}, {})).toMatchObject({ profileName: 'a', url: 'https://a.example', token: 'hsc_a', project: 'pa', tokenSource: 'config' })
    expect(resolve(file, 'f', { HOUSTON_PROFILE: 'b' }, {})).toMatchObject({ profileName: 'b', project: 'pb', tokenSource: 'none' })
    expect(resolve(file, 'f', { HOUSTON_URL: 'http://x', HOUSTON_TOKEN: 'hsc_env', HOUSTON_PROJECT: 'pe' }, {})).toMatchObject({ url: 'http://x', token: 'hsc_env', project: 'pe', tokenSource: 'env' })
    expect(resolve(file, 'f', { HOUSTON_PROJECT: 'pe' }, { project: 'pf', profile: 'b' })).toMatchObject({ project: 'pf', profileName: 'b' })
  })
  it('falls back to the placeholder server', () => {
    expect(resolve({ current: 'default', profiles: {} }, 'f', {}, {}).url).toBe('https://houston.example.com')
  })
})
