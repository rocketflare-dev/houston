import { describe, expect, it } from 'vitest'
import { breakdownFields, eventsHref, eventState, identityFields, uniqueQuery } from './events.ts'
import { querySchema } from './query/ast.ts'
import { parseState, stateToSearch } from './query/url.ts'

const rows = [
  { service: 'api', event_name: 'order.placed', trace_id: 'x', attributes: { 'user.id': 'u1', plan: 'pro' }, resource: { 'cloud.region': 'eu' } },
  { service: 'api', event_name: 'order.placed', env: 'prod', attributes: { plan: 'free' } },
]

describe('breakdownFields', () => {
  it('lists the event’s attributes, then columns with a value, then the resource; never ids or the name', () => {
    expect(breakdownFields(rows)).toEqual(['attr.plan', 'attr.user.id', 'service', 'env', 'res.cloud.region'])
  })
})

describe('identityFields', () => {
  it('only those a row carries', () => {
    expect(identityFields(rows)).toEqual(['attr.user.id'])
    expect(identityFields([])).toEqual([])
  })
})

describe('links and queries', () => {
  it('an event’s page keeps the name, project and range', () => {
    const p = new URL(eventsHref({ project: 'shop', name: 'a b&c', by: 'attr.plan', range: { last: '6h' } }), 'http://x').searchParams
    expect(Object.fromEntries(p)).toEqual({ project: 'shop', name: 'a b&c', by: 'attr.plan', last: '6h' })
    expect(eventsHref()).toBe('/events')
  })

  it('its Explorer state survives the URL, and the unique count is a valid query', () => {
    const st = eventState('order.placed', { last: '1h' }, 'shop')
    expect(parseState(stateToSearch(st))).toEqual(st)
    expect(querySchema.safeParse(uniqueQuery(st, 'attr.user.id', { last: '1h' })).success).toBe(true)
  })
})
