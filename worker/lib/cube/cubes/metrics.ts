// The Metrics cube over metrics_v1: one row per data point. Which measure suits which metric:
// gauge → valueAvg / valueLast (valueMin, valueMax); sum with delta temporality → valueSum per bucket; sum with
// cumulative temporality → valueLast (no rate conversion yet); histogram → histogramCount / histogramSum /
// histogramAvg (histogramAvgMs for durations in s). Filter on name (and type) first: a measure across different
// metrics means nothing. tokens, cost, genAi* and sql* filter themselves to the Workers client's metrics.
// No bucket percentile: a p95 needs the json bucket arrays summed element-wise across rows and then walked
// cumulatively, which is no single aggregate expression in Basin SQL (no json array unnest), so it isn't offered.
import { sql } from 'drizzle-orm'
import { str } from '../../query/compile'
import { defineCube, type Cube } from 'drizzle-cube/server'
import type { Tables } from '../tables'
import { baseDims, col, jsonDims, named, scopedSql } from './common'

export const TOKEN_METRIC = 'gen_ai.client.token.usage'
export const COST_METRIC = 'houston.gen_ai.cost'
export const GEN_AI_DURATION = 'gen_ai.client.operation.duration'
export const DB_DURATION = 'db.client.operation.duration'

export function metricsCube(t: Tables['metrics']): Cube {
  const isMetric = (metric: string) => () => sql`${t.name} = ${sql.raw(str(metric))}`
  return defineCube('Metrics', {
    title: 'Metrics',
    description:
      'OpenTelemetry metric data points, one row each. Filter on name. gauge: valueAvg or valueLast; delta sum: valueSum; cumulative sum: valueLast; histogram: histogramCount, histogramSum, histogramAvg (histogramAvgMs for durations in seconds). tokens, cost (USD), genAiCalls, genAiAvgMs, sqlOperations and sqlAvgMs need no name filter.',
    exampleQuestions: [
      'Average process.cpu.utilization per service per hour',
      'Average http.server.request.duration in ms by route',
      'Gen AI tokens by model and token type',
      'Gen AI cost in USD by model per day',
    ],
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
      histogramSumMs: {
        title: 'Histogram sum (ms)',
        type: 'sum',
        sql: () => sql`CASE WHEN ${t.unit} = 's' THEN ${t.sum} * 1000.0 ELSE ${t.sum} END`,
        description: 'Sum of observations, seconds as ms (duration histograms)',
      },
      histogramAvgMs: {
        title: 'Avg (ms)',
        type: 'calculated',
        calculatedSql: '1.0 * {histogramSumMs} / NULLIF({histogramCount}, 0)',
        description: 'Mean duration in ms: unit s converted, ms as is (duration histograms, e.g. http.server.request.duration)',
        synonyms: ['avg duration', 'latency'],
      },
      // the Workers client's metrics (otel/src/metrics.ts), each measure filtered to its metric: no name filter needed
      tokens: { title: 'Tokens', type: 'sum', sql: col(t.sum), filters: [isMetric(TOKEN_METRIC)], description: `Gen AI tokens (${TOKEN_METRIC}); split by tokenType (input, output)`, synonyms: ['token usage'] },
      cost: { title: 'Cost (USD)', type: 'sum', sql: col(t.value), filters: [isMetric(COST_METRIC)], description: `Gen AI cost in US dollars at list prices (${COST_METRIC}); only calls whose model has a known price`, synonyms: ['spend', 'usd'] },
      genAiCalls: { title: 'Gen AI calls', type: 'sum', sql: col(t.count), filters: [isMetric(GEN_AI_DURATION)], description: `Gen AI operations (${GEN_AI_DURATION} count)` },
      genAiSumMs: { title: 'Gen AI time (ms)', type: 'sum', sql: () => sql`${t.sum} * 1000.0`, filters: [isMetric(GEN_AI_DURATION)], shown: false },
      genAiAvgMs: { title: 'Gen AI avg', type: 'calculated', calculatedSql: '1.0 * {genAiSumMs} / NULLIF({genAiCalls}, 0)', description: `Mean gen AI operation duration in ms (${GEN_AI_DURATION})` },
      sqlOperations: { title: 'SQL queries', type: 'sum', sql: col(t.count), filters: [isMetric(DB_DURATION)], description: `Database operations (${DB_DURATION} count)` },
      sqlSumMs: { title: 'SQL time (ms)', type: 'sum', sql: () => sql`${t.sum} * 1000.0`, filters: [isMetric(DB_DURATION)], shown: false },
      sqlAvgMs: { title: 'SQL avg', type: 'calculated', calculatedSql: '1.0 * {sqlSumMs} / NULLIF({sqlOperations}, 0)', description: `Mean database operation duration in ms (${DB_DURATION})` },
    }),
  })
}
