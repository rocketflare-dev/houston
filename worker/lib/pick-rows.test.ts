import { expect, it } from 'vitest'
import { pickRows } from './pick-rows'

type R = { project: { slug: string }; id: string; total: number; p95: number }
const row = (slug: string, i: number, total: number, p95: number): R => ({ project: { slug }, id: `${slug}${i}`, total, p95 })
const orders = (rows: R[]) => [[...rows].sort((a, b) => b.total - a.total), [...rows].sort((a, b) => b.p95 - a.p95)]
const busy = Array.from({ length: 500 }, (_, i) => row('busy', i, 1e6 - i, 1))
const small = Array.from({ length: 30 }, (_, i) => row('small', i, 100 - i, 2))
const tiny = [row('tiny', 0, 1, 3), row('tiny', 1, 0.5, 3)]

it('keeps everything when there is room', () => expect(pickRows(orders([...small, ...tiny]), 32).size).toBe(32))

it('fills the list, a busy project leaving the others their share', () => {
  const kept = [...pickRows(orders([...busy, ...small, ...tiny]), 100)]
  const of = (slug: string) => kept.filter((r) => r.project.slug === slug).length
  expect(kept).toHaveLength(100)
  expect(of('tiny')).toBe(2)
  expect(of('small')).toBeGreaterThanOrEqual(16)
  expect(of('busy')).toBeGreaterThan(of('small'))
})

it('has the true first rows by every order, however little time they take', () => {
  const slow = Array.from({ length: 25 }, (_, i) => row('busy', 1000 + i, 0, 1e9 - i))
  const all = [...busy, ...small, ...tiny, ...slow]
  const kept = pickRows(orders(all), 100)
  for (const o of orders(all)) for (const r of o.slice(0, 25)) expect(kept.has(r), r.id).toBe(true)
})

it('keeps to its size with more projects than room', () => {
  const many = Array.from({ length: 50 }, (_, i) => row(`p${i}`, 0, i, 50 - i))
  const kept = pickRows(orders(many), 10)
  expect(kept.size).toBe(10)
  expect(kept.has(many[49]) && kept.has(many[0])).toBe(true)
})
