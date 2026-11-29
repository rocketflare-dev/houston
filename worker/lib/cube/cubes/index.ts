// The cubes for a Basin namespace, built once per isolate.
import type { Cube } from 'drizzle-cube/server'
import { tables } from '../tables'
import { logsCube } from './logs'
import { metricsCube } from './metrics'
import { spansCube } from './spans'

const byNs = new Map<string, Cube[]>()

export function cubes(ns: string): Cube[] {
  let c = byNs.get(ns)
  if (!c) {
    const t = tables(ns)
    byNs.set(ns, (c = [logsCube(t.logs), spansCube(t.spans), metricsCube(t.metrics)]))
  }
  return c
}
