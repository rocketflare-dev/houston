// @rocketflare/houston-otel: logs, spans and metrics from a Cloudflare Worker or a Node process to houston over OTLP/HTTP
// JSON. This entry has no dependencies; `./hono`, `./pino`, `./sql`, `./genai` and `./fetch` are the integrations.
export { errorMessage, exceptionAttributes, flatten } from './attributes.ts'
export {
  createHouston,
  disabledHouston,
  type EventOptions,
  type Houston,
  type HoustonOptions,
  houstonOptionsFromEnv,
  type Logger,
  type RunOptions,
  resourceAttributes,
  SDK_NAME,
  SDK_VERSION,
  type Signal,
  type Span,
  type StartSpanOptions,
} from './houston.ts'
export { formatTraceparent, isSpanId, isTraceId, newSpanId, newTraceId, parseTraceparent, type SpanContext } from './ids.ts'
export {
  type HoustonSource,
  type MessageBatchLike,
  type ScheduledLike,
  tracedStep,
  type WaitUntilContext,
  withQueue,
  withRequest,
  type WithRequestOptions,
  withScheduled,
  withStep,
  type WithStepOptions,
  type WorkflowStepLike,
} from './invocations.ts'
export {
  type Attributes,
  type AttributeValue,
  type LogData,
  logsRequest,
  metricsRequest,
  type OtlpLogsRequest,
  type OtlpMetricsRequest,
  type OtlpTracesRequest,
  SEVERITY_NUMBER,
  type SeverityName,
  type SpanData,
  type SpanEventData,
  type SpanKindName,
  type SpanStatusCode,
  tracesRequest,
} from './otlp.ts'
export { INSTRUMENTS, type MetricData } from './metrics.ts'
export { DEFAULT_GEN_AI_PRICING, type GenAiPrice, type GenAiPricing, normaliseModel } from './pricing.ts'
