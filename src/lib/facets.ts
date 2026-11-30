import { useEffect, useState } from 'react'
import { api, withProject } from './api'

import type { FacetsResponse, FacetValue } from '../../shared/query/responses'

export type { FacetValue }

// per tab: the server caches for 5 minutes too
const cache = new Map<string, { at: number; values: FacetValue[] }>()
const TTL = 60_000

/** Top values of a field (for value suggestions); [] while loading, on errors, or without a field. */
export function useFacets(project: string | null, signal: string, field: string | null, window: string): FacetValue[] {
  const key = project && field ? `${project}|${signal}|${field}|${window}` : null
  const [values, setValues] = useState<FacetValue[]>(() => (key && cache.get(key)?.values) || [])
  useEffect(() => {
    if (!key || !project || !field) return setValues([])
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < TTL) return setValues(hit.values)
    const ac = new AbortController()
    const t = setTimeout(() => {
      api<FacetsResponse>(withProject(`/facets/${encodeURIComponent(field)}?signal=${signal}&window=${window}`, project), { signal: ac.signal }).then(
        (r) => {
          cache.set(key, { at: Date.now(), values: r.values })
          setValues(r.values)
        },
        () => setValues([]),
      )
    }, 250)
    return () => {
      clearTimeout(t)
      ac.abort()
    }
  }, [key, project, signal, field, window])
  return values
}
