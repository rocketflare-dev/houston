import { describe, expect, it } from 'vitest'
import { databaseHref, dbHistogram, DEFAULT_DB_VIEW, matchesText, narrowDb, openStatement, parseDbView, statementFilter, statementTags, withDbView, type DbView } from './db-view.ts'
import { decodeFilter, encodeFilter } from './query/url.ts'

const id = 'a'.repeat(32)

describe('the view in the URL', () => {
  it('reads back what it writes, and keeps the rest of the query string', () => {
    const view: DbView = { kinds: ['repeated', 'busy'], sort: 'p95', reverse: true, q: 'orders & co', chart: 'calls', statement: id, in: 'shop' }
    const search = withDbView('?project=shop&last=1h&kind=slow', view)
    expect(parseDbView(search)).toEqual(view)
    expect(new URLSearchParams(search).get('project')).toBe('shop')
    expect(new URLSearchParams(search).get('last')).toBe('1h')
  })
  it('leaves defaults out', () => {
    expect(withDbView(withDbView('project=shop', { kinds: ['slow'], q: 'x', statement: id, sort: 'max' }), DEFAULT_DB_VIEW)).toBe('project=shop')
  })
  it('changes only what the patch names', () => {
    expect(parseDbView(withDbView(`sort=-rows&statement=${id}`, { statement: null }))).toEqual({ ...DEFAULT_DB_VIEW, sort: 'rows', reverse: true })
  })
  it('gives defaults for what doesn’t parse', () => {
    expect(parseDbView('?kind=odd&sort=-odd&chart=pie&statement=../x')).toEqual(DEFAULT_DB_VIEW)
    expect(parseDbView('?kind=odd,slow').kinds).toEqual(['slow'])
  })
  it('takes both forms of id', () => {
    expect(parseDbView(`statement=name-${'b'.repeat(16)}`).statement).toBe(`name-${'b'.repeat(16)}`)
    expect(parseDbView(`statement=${id.toUpperCase()}`).statement).toBe(id)
  })
  it('opens a statement of its own project only', () => {
    const at = (search: string, scope: string) => openStatement(parseDbView(search), scope)?.key ?? null
    expect(at(`statement=${id}`, 'shop')).toBe(`shop/${id}`)
    expect(at(`statement=${id}&in=shop`, '*')).toBe(`shop/${id}`)
    expect(at(`statement=${id}`, '*')).toBeNull()
    // the project was switched with the drawer open
    expect(at(`statement=${id}&in=shop`, 'shop')).toBe(`shop/${id}`)
    expect(at(`statement=${id}&in=shop`, 'blog')).toBeNull()
    expect(at('in=shop', '*')).toBeNull()
    expect(parseDbView(`statement=${id}&in=Not a slug`).in).toBeNull()
  })
  it('forgets whose statement it was with the statement', () => {
    expect(withDbView(`statement=${id}&in=shop`, { statement: null })).toBe('')
    expect(withDbView(`statement=${id}&in=shop`, { sort: 'p95' })).toBe(`statement=${id}&in=shop&sort=p95`)
  })
  it('narrows to a project with the rest of the view, and only its own statement', () => {
    const all = `project=*&last=1h&sort=p95&q=x&statement=${id}&in=shop`
    expect(narrowDb(all, 'shop')).toBe(`project=shop&last=1h&sort=p95&q=x&statement=${id}`)
    expect(narrowDb(all, 'blog')).toBe('project=blog&last=1h&sort=p95&q=x')
  })
  it('links to a project, a range and a statement', () => {
    expect(databaseHref({ project: 'shop', range: { last: '24h' }, statement: id })).toBe(`/database?project=shop&last=24h&statement=${id}`)
    expect(databaseHref({ project: 'shop', range: { from: 1, to: 2 } })).toBe('/database?project=shop&from=1&to=2')
  })
})

it('matches every word against the summary, operation and table', () => {
  const s = { summary: 'load basket', operation: 'SELECT', table: 'Carts' }
  expect(matchesText(s, '')).toBe(true)
  expect(matchesText(s, ' select  cart ')).toBe(true)
  expect(matchesText(s, 'select orders')).toBe(false)
})

it('tags only the statements that share a summary, with as much of the id as tells them apart', () => {
  const near = ['c'.repeat(8) + '1'.repeat(24), 'c'.repeat(8) + '2'.repeat(24)]
  const project = { slug: 'shop', name: 'Shop' }
  const tags = statementTags([
    { project, id, summary: 'SELECT carts' },
    // another project's needs no tag: the project tells it apart
    { project: { slug: 'blog', name: 'Blog' }, id, summary: 'SELECT carts' },
    { project, id: near[0], summary: 'SELECT orders' },
    { project, id: near[1], summary: 'SELECT orders' },
    { project, id: 'd'.repeat(32), summary: 'INSERT facts' },
    { project, id: `name-${'e'.repeat(16)}`, summary: 'INSERT facts' },
  ])
  expect(tags.has(`shop/${id}`) || tags.has(`blog/${id}`)).toBe(false)
  expect(tags.get(`shop/${near[0]}`)).toBe('cccccccc1')
  expect(tags.get(`shop/${near[1]}`)).toBe('cccccccc2')
  expect(tags.get(`shop/name-${'e'.repeat(16)}`)).toBe('eeeeee')
})

it('finds a statement’s spans by hash, else by span name, with a filter the Explorer accepts', () => {
  const byHash = statementFilter({ id, idKind: 'hash', spanName: 'SELECT orders' })!
  expect(byHash).toEqual({ field: 'attr.houston.db.query_hash', op: 'eq', value: id })
  expect(decodeFilter(encodeFilter(byHash), 'spans')).toEqual(byHash)
  expect(statementFilter({ id, idKind: 'text', spanName: 'SELECT orders' })).toEqual({ field: 'name', op: 'eq', value: 'SELECT orders' })
  expect(statementFilter({ id: 'name-1', idKind: 'name', spanName: null })).toBeNull()
})

it('charts time or calls', () => {
  const meta = { ms: 1, bytesScanned: 1, from: 0, to: 60_000 }
  const r = { series: { bucketSeconds: 60, buckets: [{ bucket: '1970-01-01T00:00:00.000Z', calls: 3, totalNs: 9e6, errors: 0 }] }, meta }
  expect(dbHistogram(r, 'time')).toMatchObject({ bucketSeconds: 60, meta, buckets: [{ bucket: '1970-01-01T00:00:00.000Z', value: 9e6 }] })
  expect(dbHistogram(r, 'calls').buckets[0].value).toBe(3)
})
