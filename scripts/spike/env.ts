// Spike config, read from the shell or .dev.vars (gitignored). Nothing here is committed.
import { existsSync, readFileSync } from 'node:fs'

function devVars(): Record<string, string> {
  const path = new URL('../../.dev.vars', import.meta.url)
  if (!existsSync(path)) return {}
  const out: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
  return out
}

const file = devVars()

export function env(name: string): string {
  const v = process.env[name] ?? file[name]
  if (!v) throw new Error(`set ${name} in the shell or .dev.vars`)
  return v
}

export const BUCKET = process.env.SPIKE_BUCKET ?? file.SPIKE_BUCKET ?? 'houston-dev'
export const TABLE = process.env.SPIKE_TABLE ?? file.SPIKE_TABLE ?? 'houston.logs_v1'
