import { describe, expect, it } from 'vitest'
import { normalizeCode, startedAgo } from './cli-code.ts'

describe('normalizeCode', () => {
  it('takes any case, with or without the dash or spaces', () => {
    for (const v of ['BCDF-GHJK', 'bcdfghjk', ' bcdf ghjk ', 'Bcdf-gHjk']) expect(normalizeCode(v)).toBe('BCDF-GHJK')
  })

  it('refuses short, long, vowelled and non-string input', () => {
    for (const v of ['BCDF-GHJ', 'BCDF-GHJKL', 'ABCD-EFGH', 42, null, 'B'.repeat(30)]) expect(normalizeCode(v)).toBeNull()
  })
})

describe('startedAgo', () => {
  it('counts seconds under a minute, then minutes', () => {
    expect(startedAgo(0)).toBe('0 s ago')
    expect(startedAgo(59)).toBe('59 s ago')
    expect(startedAgo(61)).toBe('1 min ago')
    expect(startedAgo(600)).toBe('10 min ago')
  })
})
