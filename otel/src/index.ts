// @rocketflare/houston-otel: logs and spans from a Cloudflare Worker to houston over OTLP/HTTP JSON. This entry has
// no dependencies; `./hono`, `./pino`, `./sql` and `./genai` are the integrations.
export { errorMessage, exceptionAttributes, flatten } from './attributes.ts'
export {
  createHouston,
  disabledHouston,
  type Houston,
  type HoustonOptions,
  houstonOptionsFromEnv,
  type Logger,
  type RunOptions,
  resourceAttributes,
  SDK_NAME,
  SDK_VERSION,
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
  type OtlpLogsRequest,
  type OtlpTracesRequest,
  SEVERITY_NUMBER,
  type SeverityName,
  type SpanData,
  type SpanEventData,
  type SpanKindName,
  type SpanStatusCode,
  tracesRequest,
} from './otlp.ts'
