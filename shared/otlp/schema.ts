// The Basin stream schemas (basin/*.schema.json are the source; basin-setup creates the streams from them).
import logs from '../../basin/logs_v1.schema.json' with { type: 'json' }
import spans from '../../basin/spans_v1.schema.json' with { type: 'json' }
import metrics from '../../basin/metrics_v1.schema.json' with { type: 'json' }

export type FieldType = 'string' | 'bool' | 'int32' | 'int64' | 'float32' | 'float64' | 'timestamp' | 'json'
export type Field = { name: string; type: FieldType; required: boolean }
export type StreamSchema = { fields: Field[] }

export type Signal = 'logs' | 'traces' | 'metrics'

/** Stream per signal: the name in Basin and the Worker binding. */
export const STREAMS = {
  logs: { name: 'logs_v1', binding: 'LOGS', schema: logs as StreamSchema },
  traces: { name: 'spans_v1', binding: 'SPANS', schema: spans as StreamSchema },
  metrics: { name: 'metrics_v1', binding: 'METRICS', schema: metrics as StreamSchema },
} as const
