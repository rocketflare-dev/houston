// Which rows a list over several projects keeps when it has more than it may answer.

/**
 * `n` of the rows. `orders` holds all of them once per way they can be sorted, best first. Half the room goes to the
 * first rows of each order, whosever they are, so whichever way the list is sorted it starts with the true first ones
 * (n / 2 / orders of them at least). The other half goes round the projects, each with its own first rows by each order
 * in turn: a busy one can't push the others out. What a project doesn't need is left to the rest.
 */
export function pickRows<T extends { project: { slug: string } }>(orders: readonly (readonly T[])[], n: number): Set<T> {
  const picked = new Set<T>()
  if (orders[0].length <= n) return new Set(orders[0])
  /** Takes the next one of a list that isn't in yet. */
  const taker = (list: readonly T[]) => {
    let i = 0
    return () => {
      while (i < list.length && picked.has(list[i])) i++
      if (i < list.length) picked.add(list[i])
    }
  }
  const half = Math.ceil(n / 2)
  const overall = orders.map((o) => {
    let i = 0
    // by depth, picked already or not: the promise is about each order's first rows
    return () => void (i < o.length && picked.add(o[i++]))
  })
  for (let turn = 0; picked.size < half; turn++) overall[turn % overall.length]()
  const slugs = [...new Set(orders[0].map((r) => r.project.slug))]
  const own = slugs.map((slug) => orders.map((o) => taker(o.filter((r) => r.project.slug === slug))))
  for (let round = 0; picked.size < n; round++) for (const p of own) if (picked.size < n) p[round % p.length]()
  return picked
}
