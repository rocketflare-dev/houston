import { expect, it } from 'vitest'
import { seal, unseal } from './seal'

it('opens only with the secret it was sealed under, and never seals the same way twice', async () => {
  const a = await seal('one', { token: 'plaintext' })
  expect(await unseal('one', a)).toEqual({ token: 'plaintext' })
  expect(await unseal('two', a)).toBeNull()
  expect(await seal('one', { token: 'plaintext' })).not.toBe(a)
  expect(a).not.toContain('plaintext')
})

it('answers null for what is malformed or was changed', async () => {
  const a = await seal('one', 'payload')
  for (const v of ['', '.', 'abc', '%%.%%', a.slice(0, -4) + 'AAAA']) expect(await unseal('one', v), v).toBeNull()
})
