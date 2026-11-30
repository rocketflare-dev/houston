// Shared parity fixtures: (row, filters/search, expected). shared/query/match.test.ts runs them through the matcher,
// worker/lib/query/compile.test.ts through the compiled SQL (on SQLite with Basin's functions modelled), and
// scripts/match-parity.ts through Basin SQL itself.
import type { QueryInput, Signal } from './ast.ts'
import type { Row } from './match.ts'

/** `noSqlite`: SQLite (the compile tests' engine) has no NaN; only the matcher and Basin run these. */
export type MatchFixture = { name: string; signal: Signal; row: Row; filters?: QueryInput['filters']; search?: string; match: boolean; noSqlite?: true }

export const LOG: Row = {
  project_id: 'p1',
  ts: '2026-11-28T12:00:00.250Z',
  service: 'checkout',
  severity: 'ERROR',
  severity_number: 17,
  body: 'Payment Timed Out after 3 retries (Straße)',
  trace_id: '5b8efff798038103d269b633813fc60c',
  http_method: 'POST',
  http_route: '/orders/:id',
  http_status: 503,
  env: 'production',
  host: 'checkout-1',
  resource: { 'cloud.region': 'eu-west-1', 'k8s.pod': 'co-7f9' },
  attributes: { 'user.id': 'u-42', 'retry.count': 3, ratio: 0.25, retryable: true, 'code.str': '500', big: '12345678901234567890', nan: 'NaN', inf: 'Infinity', ninf: '-Infinity', 'flag.str': 'false', empty: null, list: [1, 2], nested: { a: 1 }, emoji: '😀x' },
}

/** Few columns, no attributes or resource at all. */
export const BARE_LOG: Row = { project_id: 'p1', ts: '2026-11-28T12:00:01.000Z', service: 'web', severity: 'INFO', severity_number: 9 }

export const SPAN: Row = {
  project_id: 'p1',
  ts: '2026-11-28T12:00:00.000Z',
  service: 'api-gateway',
  trace_id: '5b8efff798038103d269b633813fc60c',
  span_id: 'eee19b7ec3c1b174',
  name: 'GET /cart',
  kind: 'SERVER',
  duration_ns: 152_000_000,
  status: 'OK',
  http_method: 'GET',
  http_route: '/cart',
  http_status: 200,
  attributes: { 'url.path': '/cart' },
  events: [],
  links: [],
}

export const METRIC: Row = { project_id: 'p1', ts: '2026-11-28T12:00:00.000Z', service: 'api', name: 'http.server.requests', type: 'sum', monotonic: true, value: 41, attributes: { 'http.route': '/cart' } }

/** attributes whose JSON text is exactly `bytes` long in UTF-8 (`fill` is one character of `width` bytes). */
const sizedAttributes = (bytes: number, fill = 'x', width = 1): Row => {
  const base = { 'user.id': 'u-42', 'retry.count': 3, pad: '' }
  const room = bytes - JSON.stringify(base).length
  return { ...base, pad: fill.repeat(Math.floor(room / width)) + 'x'.repeat(room % width) }
}
/** attributes over Basin's json limit (JSON_GET_MAX_BYTES): every read of them is as if absent. resource still reads. */
export const BIG_LOG: Row = { ...LOG, attributes: sizedAttributes(2001) }
/** At the limit: read. */
const EDGE_LOG: Row = { ...LOG, attributes: sizedAttributes(2000) }
/** Under 2000 UTF-16 units but over 2000 UTF-8 bytes: bytes count. */
const WIDE_LOG: Row = { ...LOG, attributes: sizedAttributes(2001, 'é', 2) }

const log = (name: string, filters: QueryInput['filters'], match: boolean, row: Row = LOG): MatchFixture => ({ name, signal: 'logs', row, filters, match })
const nan = (name: string, filters: QueryInput['filters'], match: boolean): MatchFixture => ({ ...log(name, filters, match), noSqlite: true })

export const FIXTURES: MatchFixture[] = [
  // eq / neq on columns
  log('eq string column', [{ field: 'service', op: 'eq', value: 'checkout' }], true),
  log('eq is case-sensitive', [{ field: 'service', op: 'eq', value: 'Checkout' }], false),
  log('eq number column', [{ field: 'http_status', op: 'eq', value: 503 }], true),
  log('eq absent column', [{ field: 'span_id', op: 'eq', value: 'x' }], false),
  log('neq present, different', [{ field: 'env', op: 'neq', value: 'staging' }], true),
  log('neq present, same', [{ field: 'env', op: 'neq', value: 'production' }], false),
  log('neq absent column matches', [{ field: 'env', op: 'neq', value: 'production' }], true, BARE_LOG),
  // in / not_in
  log('in', [{ field: 'service', op: 'in', value: ['web', 'checkout'] }], true),
  log('in, none', [{ field: 'service', op: 'in', value: ['web', 'api'] }], false),
  log('in numbers', [{ field: 'http_status', op: 'in', value: [500, 503] }], true),
  log('in absent', [{ field: 'http_status', op: 'in', value: [500, 503] }], false, BARE_LOG),
  log('not_in', [{ field: 'service', op: 'not_in', value: ['checkout'] }], false),
  log('not_in other', [{ field: 'service', op: 'not_in', value: ['web'] }], true),
  log('not_in absent matches', [{ field: 'host', op: 'not_in', value: ['checkout-1'] }], true, BARE_LOG),
  // contains / starts_with
  log('contains is case-insensitive', [{ field: 'body', op: 'contains', value: 'timed out' }], true),
  log('contains, needle upper', [{ field: 'body', op: 'contains', value: 'PAYMENT' }], true),
  log('contains unicode lowercase', [{ field: 'body', op: 'contains', value: 'STRASSE' }], false),
  log('contains ß', [{ field: 'body', op: 'contains', value: 'straße' }], true),
  log('contains absent', [{ field: 'body', op: 'contains', value: 'x' }], false, BARE_LOG),
  log('starts_with is case-sensitive', [{ field: 'host', op: 'starts_with', value: 'checkout-' }], true),
  log('starts_with, other case', [{ field: 'host', op: 'starts_with', value: 'Checkout' }], false),
  // ranges
  log('gte number', [{ field: 'severity_number', op: 'gte', value: 17 }], true),
  log('gt number, equal', [{ field: 'severity_number', op: 'gt', value: 17 }], false),
  log('lt number, absent', [{ field: 'http_status', op: 'lt', value: 1000 }], false, BARE_LOG),
  log('gt string, byte order', [{ field: 'service', op: 'gt', value: 'Zebra' }], true),
  log('lte string', [{ field: 'service', op: 'lte', value: 'checkout' }], true),
  log('ts gt', [{ field: 'ts', op: 'gt', value: '2026-11-28T12:00:00Z' }], true),
  log('ts gt, sub-ms value', [{ field: 'ts', op: 'gt', value: '2026-11-28T12:00:00.250000001Z' }], false),
  log('ts gte, same instant other precision', [{ field: 'ts', op: 'gte', value: '2026-11-28T12:00:00.25Z' }], true),
  log('ts lt', [{ field: 'ts', op: 'lt', value: '2026-11-28T12:00:00.250Z' }], false),
  // exists
  log('exists column', [{ field: 'trace_id', op: 'exists' }], true),
  log('exists false column', [{ field: 'trace_id', op: 'exists', value: false }], true, BARE_LOG),
  log('exists attr', [{ field: 'attr.user.id', op: 'exists' }], true),
  log('exists attr with a null value', [{ field: 'attr.empty', op: 'exists' }], true),
  log('exists attr, absent', [{ field: 'attr.nope', op: 'exists' }], false),
  log('exists false attr, no attributes at all', [{ field: 'attr.nope', op: 'exists', value: false }], true, BARE_LOG),
  log('exists attr, no attributes at all', [{ field: 'attr.user.id', op: 'exists' }], false, BARE_LOG),
  // json fields: the value's type picks the extraction
  log('attr string eq', [{ field: 'attr.user.id', op: 'eq', value: 'u-42' }], true),
  log('res string eq', [{ field: 'res.cloud.region', op: 'eq', value: 'eu-west-1' }], true),
  log('attr int as number', [{ field: 'attr.retry.count', op: 'gte', value: 3 }], true),
  log('attr float', [{ field: 'attr.ratio', op: 'lt', value: 0.5 }], true),
  log('attr number is not a string', [{ field: 'attr.retry.count', op: 'eq', value: '3' }], false),
  log('attr numeric string as number', [{ field: 'attr.code.str', op: 'eq', value: 500 }], true),
  log('attr numeric string as string', [{ field: 'attr.code.str', op: 'eq', value: '500' }], true),
  log('attr big int string as number', [{ field: 'attr.big', op: 'gt', value: 1e19 }], true),
  nan('attr NaN string orders above every number', [{ field: 'attr.nan', op: 'gt', value: 1e308 }], true),
  nan('attr NaN string is not less', [{ field: 'attr.nan', op: 'lt', value: 0 }], false),
  nan('attr NaN string, neq matches', [{ field: 'attr.nan', op: 'neq', value: 0 }], true),
  nan('attr NaN string, eq does not', [{ field: 'attr.nan', op: 'in', value: [0, 1] }], false),
  log('attr Infinity string', [{ field: 'attr.inf', op: 'gt', value: 1e308 }], true),
  log('attr -Infinity string', [{ field: 'attr.ninf', op: 'lt', value: -1e308 }], true),
  log('attr Infinity string as a string', [{ field: 'attr.inf', op: 'eq', value: 'Infinity' }], true),
  log('attr bool', [{ field: 'attr.retryable', op: 'eq', value: true }], true),
  log('attr bool string', [{ field: 'attr.flag.str', op: 'eq', value: false }], true),
  log('attr bool is not a string', [{ field: 'attr.retryable', op: 'eq', value: 'true' }], false),
  log('attr number is not a bool', [{ field: 'attr.retry.count', op: 'neq', value: true }], true),
  log('attr array is absent for eq', [{ field: 'attr.list', op: 'eq', value: '[1,2]' }], false),
  log('attr object, neq matches', [{ field: 'attr.nested', op: 'neq', value: 'x' }], true),
  log('attr null value, neq matches', [{ field: 'attr.empty', op: 'neq', value: 'x' }], true),
  log('attr contains', [{ field: 'attr.user.id', op: 'contains', value: 'U-4' }], true),
  log('attr starts_with', [{ field: 'res.k8s.pod', op: 'starts_with', value: 'co-' }], true),
  log('attr in strings', [{ field: 'attr.user.id', op: 'in', value: ['u-1', 'u-42'] }], true),
  log('attr in numbers', [{ field: 'attr.retry.count', op: 'in', value: [1, 2] }], false),
  log('attr not_in, absent', [{ field: 'attr.user.id', op: 'not_in', value: ['u-42'] }], true, BARE_LOG),
  log('attr astral order', [{ field: 'attr.emoji', op: 'gt', value: '￿' }], true),
  // promoted keys are their columns
  log('attr.http.route is http_route', [{ field: 'attr.http.route', op: 'eq', value: '/orders/:id' }], true),
  log('old status code name', [{ field: 'attr.http.status_code', op: 'gte', value: 500 }], true),
  log('res.service.name is service', [{ field: 'res.service.name', op: 'eq', value: 'checkout' }], true),
  log('res.deployment.environment is env', [{ field: 'res.deployment.environment', op: 'eq', value: 'production' }], true),
  // several filters: all must hold
  log('and, all true', [{ field: 'service', op: 'eq', value: 'checkout' }, { field: 'severity', op: 'in', value: ['ERROR', 'FATAL'] }], true),
  log('and, one false', [{ field: 'service', op: 'eq', value: 'checkout' }, { field: 'severity', op: 'eq', value: 'WARN' }], false),
  // search
  { name: 'search body, any case', signal: 'logs', row: LOG, search: 'TIMED', match: true },
  { name: 'search body, miss', signal: 'logs', row: LOG, search: 'refused', match: false },
  { name: 'search, no body', signal: 'logs', row: BARE_LOG, search: 'web', match: false },
  { name: 'search with filters', signal: 'logs', row: LOG, search: 'payment', filters: [{ field: 'http_status', op: 'gte', value: 500 }], match: true },
  // json over the size limit reads as absent
  log('big attr eq', [{ field: 'attr.user.id', op: 'eq', value: 'u-42' }], false, BIG_LOG),
  log('big attr neq matches', [{ field: 'attr.user.id', op: 'neq', value: 'u-1' }], true, BIG_LOG),
  log('big attr number gt', [{ field: 'attr.retry.count', op: 'gt', value: 1 }], false, BIG_LOG),
  log('big attr exists', [{ field: 'attr.user.id', op: 'exists', value: true }], false, BIG_LOG),
  log('big attr exists false matches', [{ field: 'attr.user.id', op: 'exists', value: false }], true, BIG_LOG),
  log('big attr not_in matches', [{ field: 'attr.user.id', op: 'not_in', value: ['u-42'] }], true, BIG_LOG),
  log('big attr, small resource still reads', [{ field: 'res.cloud.region', op: 'eq', value: 'eu-west-1' }], true, BIG_LOG),
  log('attr at the limit reads', [{ field: 'attr.user.id', op: 'eq', value: 'u-42' }], true, EDGE_LOG),
  log('attr at the limit exists', [{ field: 'attr.retry.count', op: 'exists', value: true }], true, EDGE_LOG),
  log('attr over the limit in UTF-8 bytes', [{ field: 'attr.user.id', op: 'eq', value: 'u-42' }], false, WIDE_LOG),
  // spans and metrics
  { name: 'span duration', signal: 'spans', row: SPAN, filters: [{ field: 'duration_ns', op: 'gt', value: 100_000_000 }], match: true },
  { name: 'span root (no parent)', signal: 'spans', row: SPAN, filters: [{ field: 'parent_span_id', op: 'exists', value: false }], match: true },
  { name: 'span search name', signal: 'spans', row: SPAN, search: 'get /CART', match: true },
  { name: 'span status neq', signal: 'spans', row: SPAN, filters: [{ field: 'status', op: 'neq', value: 'ERROR' }], match: true },
  { name: 'metric bool column', signal: 'metrics', row: METRIC, filters: [{ field: 'monotonic', op: 'eq', value: true }], match: true },
  { name: 'metric bool column neq', signal: 'metrics', row: METRIC, filters: [{ field: 'monotonic', op: 'neq', value: true }], match: false },
  { name: 'metric http.route stays an attribute', signal: 'metrics', row: METRIC, filters: [{ field: 'attr.http.route', op: 'eq', value: '/cart' }], match: true },
]
