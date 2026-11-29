// Test helpers: a recording fetch that keeps every POST, OTLP attributes back to a plain object, default options.
import type { OtlpLogsRequest, OtlpTracesRequest } from '../src/otlp.ts'

export interface Post {
  url: string
  headers: Headers
  body: unknown
}

/** A `fetch` that records every POST and answers with `status` (or throws when `fail`). */
export function recordingFetch(options: { status?: number; fail?: boolean } = {}) {
  const posts: Post[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    posts.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
    if (options.fail) throw new TypeError('network down')
    return new Response(options.status && options.status >= 400 ? 'nope' : '', { status: options.status ?? 200 })
  }
  const logs = () =>
    posts.filter((p) => p.url.endsWith('/v1/logs')).flatMap((p) => (p.body as OtlpLogsRequest).resourceLogs[0].scopeLogs[0].logRecords)
  const spans = () =>
    posts.filter((p) => p.url.endsWith('/v1/traces')).flatMap((p) => (p.body as OtlpTracesRequest).resourceSpans[0].scopeSpans[0].spans)
  return { fetchImpl, posts, logs, spans }
}

/** OTLP key/values back to a plain object, values unwrapped. */
export function attrs(list: readonly { key: string; value: object }[] | undefined) {
  const out: Record<string, unknown> = {}
  for (const { key, value } of list ?? []) {
    const v = value as { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean; arrayValue?: { values: object[] } }
    out[key] =
      v.stringValue ??
      (v.intValue !== undefined ? Number(v.intValue) : undefined) ??
      v.doubleValue ??
      v.boolValue ??
      v.arrayValue?.values.map((x) => Object.values(x)[0])
  }
  return out
}

export const OPTIONS = {
  endpoint: 'https://houston.example.test/',
  apiKey: 'hs_test_key',
  serviceName: 'checkout',
  serviceVersion: 'abc123',
  environment: 'test',
}
