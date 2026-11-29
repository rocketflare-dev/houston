// The Metrics cube over metrics_v1: one row per data point. Which measure suits which metric:
// gauge → valueAvg / valueLast (valueMin, valueMax); sum with delta temporality → valueSum per bucket; sum with
// cumulative temporality → valueLast (no rate conversion yet); histogram → histogramCount / histogramSum /
// histogramAvg. Filter on name (and type) first: a measure across different metrics means nothing.
import { sql } from 'drizzle-orm'
import { defineCube, type Cube } from 'drizzle-cube/server'
import type { Tables } from '../tables'
import { baseDims, col, jsonDims, named, scopedSql } from './common'

export function metricsCube(t: Tables['metrics']): Cube {
  return defineCube('Metrics', {
    title: 'Metrics',
    description:
      'OpenTelemetry metric data points, one row each. Filter on name. gauge: valueAvg or valueLast; delta sum: valueSum; cumulative sum: valueLast; histogram: histogramCount, histogramSum, histogramAvg.',
    exampleQuestions: ['Average process.cpu.utilization per service per hour', 'http.server.request.count per minute'],
    sql: scopedSql(t),
    dimensions: named({
      ...baseDims(t),
      name: { title: 'Metric name', type: 'string', sql: col(t.name), synonyms: ['metric'] },
      type: { title: 'Metric type', type: 'string', sql: col(t.type), description: 'gauge, sum, histogram, exponential_histogram or summary' },
      unit: { title: 'Unit', type: 'string', sql: col(t.unit) },
      description: { title: 'Description', type: 'string', sql: col(t.description) },
      temporality: { title: 'Temporality', type: 'string', sql: col(t.temporality), description: 'delta or cumulative (sums, histograms)' },
      monotonic: { title: 'Monotonic', type: 'boolean', sql: col(t.monotonic) },
      startTs: { title: 'Start time', type: 'time', sql: col(t.startTs), shown: false },
      bucketsRaw: { title: 'Buckets (JSON)', type: 'string', sql: col(t.buckets), shown: false },
      ...jsonDims(t, 'metrics'),
    }),
    measures: named({
      count: { title: 'Data points', type: 'count', sql: col(t.ts), synonyms: ['points'] },
      valueSum: { title: 'Value (sum)', type: 'sum', sql: col(t.value), description: 'For delta sums (counters)' },
      valueAvg: { title: 'Value (avg)', type: 'avg', sql: col(t.value), description: 'For gauges' },
      valueMin: { title: 'Value (min)', type: 'min', sql: col(t.value) },
      valueMax: { title: 'Value (max)', type: 'max', sql: col(t.value) },
      valueLast: { title: 'Value (last)', type: 'number', sql: () => sql`last_value(${t.value} ORDER BY ${t.ts})`, description: 'The latest value in the bucket: gauges and cumulative sums' },
      histogramCount: { title: 'Histogram count', type: 'sum', sql: col(t.count), description: 'Observations (histograms)' },
      histogramSum: { title: 'Histogram sum', type: 'sum', sql: col(t.sum), description: 'Sum of observations (histograms)' },
      histogramAvg: { title: 'Histogram avg', type: 'calculated', calculatedSql: '1.0 * {histogramSum} / NULLIF({histogramCount}, 0)', description: 'Mean observation (histograms)' },
    }),
  })
}
