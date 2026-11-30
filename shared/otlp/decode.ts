// OTLP/HTTP request bodies (protobuf or JSON) to the generated request messages, and responses back.
import { create, fromBinary, fromJson, toBinary, toJson, type DescMessage, type JsonValue, type MessageInitShape } from '@bufbuild/protobuf'
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire'
import type { GenMessage } from '@bufbuild/protobuf/codegenv2'
import {
  ExportLogsServiceRequestSchema,
  ExportLogsServiceResponseSchema,
  type ExportLogsServiceRequest,
} from './gen/opentelemetry/proto/collector/logs/v1/logs_service_pb.ts'
import {
  ExportTraceServiceRequestSchema,
  ExportTraceServiceResponseSchema,
  type ExportTraceServiceRequest,
} from './gen/opentelemetry/proto/collector/trace/v1/trace_service_pb.ts'
import {
  ExportMetricsServiceRequestSchema,
  ExportMetricsServiceResponseSchema,
  type ExportMetricsServiceRequest,
} from './gen/opentelemetry/proto/collector/metrics/v1/metrics_service_pb.ts'
import type { Signal } from './schema.ts'

export type Requests = { logs: ExportLogsServiceRequest; traces: ExportTraceServiceRequest; metrics: ExportMetricsServiceRequest }
export type Encoding = 'protobuf' | 'json'

const REQUEST = { logs: ExportLogsServiceRequestSchema, traces: ExportTraceServiceRequestSchema, metrics: ExportMetricsServiceRequestSchema }

const ID_KEYS = new Set(['traceId', 'spanId', 'parentSpanId', 'trace_id', 'span_id', 'parent_span_id'])
const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/

function hexToB64(hex: string): string {
  let s = ''
  for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16))
  return btoa(s)
}

/**
 * OTLP JSON writes trace and span ids as hex, where proto3 JSON expects base64. Rewrites them in place (anywhere:
 * spans, links, log records, exemplars). Attribute keys are values (`{ key, value }`), so they are never touched.
 * Ids that aren't hex are left alone and read as base64.
 */
function hexIds(v: unknown): void {
  if (Array.isArray(v)) for (const x of v) hexIds(x)
  else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    for (const k in o) {
      const x = o[k]
      if (typeof x === 'string') {
        if (ID_KEYS.has(k) && HEX_RE.test(x)) o[k] = hexToB64(x)
      } else if (x && typeof x === 'object') hexIds(x)
    }
  }
}

export class DecodeError extends Error {}

/** Throws DecodeError on a body that isn't a valid request of this signal. */
export function decodeRequest<S extends Signal>(signal: S, encoding: Encoding, body: Uint8Array): Requests[S] {
  const schema = REQUEST[signal] as unknown as GenMessage<Requests[S]>
  try {
    if (encoding === 'protobuf') return fromBinary(schema, body)
    const json = JSON.parse(new TextDecoder().decode(body)) as JsonValue
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new DecodeError('not a JSON object')
    hexIds(json)
    // receivers must ignore unknown fields (OTLP spec); int64s may be strings or numbers, enums names or integers
    return fromJson(schema, json, { ignoreUnknownFields: true })
  } catch (e) {
    throw e instanceof DecodeError ? e : new DecodeError(e instanceof Error ? e.message : String(e))
  }
}

/** The success body, with partial_success only when something was rejected or there is a warning. */
export function encodeResponse(signal: Signal, encoding: Encoding, rejected: number, errorMessage: string): Uint8Array | string {
  const enc = <D extends DescMessage>(schema: D, init: MessageInitShape<D>) => {
    const msg = create(schema, init)
    return encoding === 'protobuf' ? toBinary(schema, msg) : JSON.stringify(toJson(schema, msg))
  }
  const n = BigInt(rejected)
  const some = rejected > 0 || errorMessage !== ''
  if (signal === 'logs') return enc(ExportLogsServiceResponseSchema, { partialSuccess: some ? { rejectedLogRecords: n, errorMessage } : undefined })
  if (signal === 'traces') return enc(ExportTraceServiceResponseSchema, { partialSuccess: some ? { rejectedSpans: n, errorMessage } : undefined })
  return enc(ExportMetricsServiceResponseSchema, { partialSuccess: some ? { rejectedDataPoints: n, errorMessage } : undefined })
}

/** google.rpc.Status ({ code, message }), the OTLP error body. Codes are gRPC codes (3 invalid argument, 16 unauthenticated). */
export function encodeStatus(encoding: Encoding, code: number, message: string): Uint8Array | string {
  if (encoding === 'json') return JSON.stringify({ code, message })
  return new BinaryWriter().tag(1, WireType.Varint).int32(code).tag(2, WireType.LengthDelimited).string(message).finish()
}
