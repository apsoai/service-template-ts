/**
 * OpenTelemetry auto-instrumentation bootstrap.
 *
 * This module MUST be imported before anything else (before Nest, HTTP, pg,
 * TypeORM are loaded) so OpenTelemetry can patch those libraries as they load.
 * It is wired as the very first import in `main.ts` and `lambda.ts`.
 *
 * Safe by default: if neither `OTEL_ENABLED=true` nor `OTEL_EXPORTER_OTLP_ENDPOINT`
 * is set, this is a no-op. It never crashes local dev, never blocks startup on an
 * unreachable collector, and adds no runtime dependency on any Apso endpoint.
 *
 * Enable it by setting `OTEL_EXPORTER_OTLP_ENDPOINT` (and optionally `OTEL_SERVICE_NAME`).
 * See README "Observability (OpenTelemetry)".
 */
import { NodeSDK } from '@opentelemetry/sdk-node';
import type { api, core, tracing } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import {
  getIdentityAttributes,
  getPackageMeta,
  getServiceName,
} from './utils/service-metadata';

type Attributes = api.Attributes;
type SpanStatus = api.SpanStatus;
type ExportResult = core.ExportResult;
type ReadableSpan = tracing.ReadableSpan;
type SpanExporter = tracing.SpanExporter;
type TimedEvent = tracing.TimedEvent;

type SpanWithOptionalScope = ReadableSpan & {
  instrumentationLibrary?: { name?: string };
  instrumentationScope?: { name?: string };
};

const STRIPPED_DB_ATTRIBUTES = new Set([
  'db.statement',
  'db.query.text',
  'db.postgresql.values',
]);
const DB_QUERY_PARAM_PREFIX = 'db.query.parameter.';
const DB_INSTRUMENTATION_PATTERN =
  /^@opentelemetry\/instrumentation-(pg|knex|mysql2?|mongodb|mongoose|ioredis|redis)/;
const DB_ERROR_PATTERN =
  /\b(?:QueryFailedError|TypeORMError|DatabaseError|PgError)\b/;
const PG_QUERY_PREFIX = 'pg.query:';
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9_.:-]+$/;

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = (value || '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

/**
 * SQL statement text, bound query parameters, and database error details are
 * stripped from exported spans by default. Set APSO_TRACE_SQL to a truthy
 * value (`true`, `1`, or `yes`) for local debugging only.
 */
export function isSqlCaptureEnabled(): boolean {
  return isTruthyFlag(process.env.APSO_TRACE_SQL);
}

function isSensitiveDbAttribute(key: string): boolean {
  return (
    STRIPPED_DB_ATTRIBUTES.has(key) || key.startsWith(DB_QUERY_PARAM_PREFIX)
  );
}

function redactAttributes(attributes: Attributes): Attributes {
  let changed = false;
  const cleaned: Attributes = {};
  for (const key of Object.keys(attributes)) {
    if (isSensitiveDbAttribute(key)) {
      changed = true;
      continue;
    }
    cleaned[key] = attributes[key];
  }
  return changed ? cleaned : attributes;
}

function isDatabaseSpan(span: ReadableSpan): boolean {
  for (const key of Object.keys(span.attributes)) {
    if (key.startsWith('db.')) return true;
  }
  const scoped = span as SpanWithOptionalScope;
  const scopeName =
    scoped.instrumentationLibrary?.name ??
    scoped.instrumentationScope?.name ??
    '';
  return DB_INSTRUMENTATION_PATTERN.test(scopeName);
}

function isDbErrorEvent(event: TimedEvent): boolean {
  if (event.name !== 'exception' || !event.attributes) return false;
  const rawType = event.attributes['exception.type'];
  if (typeof rawType === 'string' && DB_ERROR_PATTERN.test(rawType)) {
    return true;
  }
  const rawStack = event.attributes['exception.stacktrace'];
  if (typeof rawStack === 'string') {
    const firstLine = rawStack.split(/\r?\n/, 1)[0];
    if (DB_ERROR_PATTERN.test(firstLine)) {
      return true;
    }
  }
  return false;
}

function hasPropagatedDbError(span: ReadableSpan): boolean {
  return span.events.some(isDbErrorEvent);
}

function redactStatus(status: SpanStatus): SpanStatus {
  return status.message === undefined ? status : { code: status.code };
}

function redactEvents(events: TimedEvent[]): TimedEvent[] {
  let changed = false;
  const cleaned = events.map((event) => {
    if (event.name !== 'exception' || !event.attributes) return event;
    const attrs = event.attributes;
    if (!('exception.message' in attrs) && !('exception.stacktrace' in attrs)) {
      return event;
    }
    changed = true;
    const nextAttrs: Attributes = {};
    for (const key of Object.keys(attrs)) {
      if (key === 'exception.message' || key === 'exception.stacktrace')
        continue;
      nextAttrs[key] = attrs[key];
    }
    return { ...event, attributes: nextAttrs };
  });
  return changed ? cleaned : events;
}

function splitPgQueryName(
  rest: string,
  attributes: Attributes,
): { token: string; dbSuffix: string } {
  const rawDbName = attributes['db.name'] ?? attributes['db.namespace'];
  if (typeof rawDbName === 'string' && rawDbName.length > 0) {
    const suffix = ` ${rawDbName}`;
    if (rest.endsWith(suffix) && SAFE_TOKEN_PATTERN.test(rawDbName)) {
      return {
        token: rest.slice(0, rest.length - suffix.length),
        dbSuffix: suffix,
      };
    }
    return { token: rest, dbSuffix: '' };
  }
  const lastSpace = rest.lastIndexOf(' ');
  if (lastSpace !== -1) {
    const candidateDb = rest.slice(lastSpace + 1);
    if (SAFE_TOKEN_PATTERN.test(candidateDb)) {
      return {
        token: rest.slice(0, lastSpace),
        dbSuffix: ` ${candidateDb}`,
      };
    }
  }
  return { token: rest, dbSuffix: '' };
}

function sanitizeDbSpanName(span: ReadableSpan): string {
  if (!span.name.startsWith(PG_QUERY_PREFIX)) return span.name;
  const rest = span.name.slice(PG_QUERY_PREFIX.length);
  const { token, dbSuffix } = splitPgQueryName(rest, span.attributes);
  if (SAFE_TOKEN_PATTERN.test(token)) {
    return dbSuffix ? `${PG_QUERY_PREFIX}${token}${dbSuffix}` : span.name;
  }
  const verbMatch = token.match(/^[A-Za-z]+/);
  const normalizedVerb = verbMatch ? verbMatch[0].toUpperCase() : 'QUERY';
  return `${PG_QUERY_PREFIX}${normalizedVerb}${dbSuffix}`;
}

function redactSpan(span: ReadableSpan): ReadableSpan {
  const isDb = isDatabaseSpan(span);
  const stripErrors = isDb || hasPropagatedDbError(span);

  const nextAttributes = redactAttributes(span.attributes);
  const nextStatus = stripErrors ? redactStatus(span.status) : span.status;
  const nextEvents = stripErrors ? redactEvents(span.events) : span.events;
  const nextName = isDb ? sanitizeDbSpanName(span) : span.name;

  const descriptors: PropertyDescriptorMap = {};
  let changed = false;

  if (nextAttributes !== span.attributes) {
    descriptors.attributes = {
      value: nextAttributes,
      enumerable: true,
      configurable: true,
    };
    changed = true;
  }
  if (nextStatus !== span.status) {
    descriptors.status = {
      value: nextStatus,
      enumerable: true,
      configurable: true,
    };
    changed = true;
  }
  if (nextEvents !== span.events) {
    descriptors.events = {
      value: nextEvents,
      enumerable: true,
      configurable: true,
    };
    changed = true;
  }
  if (nextName !== span.name) {
    descriptors.name = {
      value: nextName,
      enumerable: true,
      configurable: true,
    };
    changed = true;
  }

  if (!changed) return span;

  const cloned = Object.create(span) as ReadableSpan;
  Object.defineProperties(cloned, descriptors);
  return cloned;
}

/**
 * Wraps a SpanExporter to strip SQL statement text, bound parameters, unsafe
 * pg span names, and database error details unless APSO_TRACE_SQL is truthy.
 * Original ReadableSpan instances are never mutated.
 */
export function wrapTraceExporter(
  innerExporter: SpanExporter,
  captureSql = isSqlCaptureEnabled(),
): SpanExporter {
  if (captureSql) {
    return innerExporter;
  }
  const wrapper: SpanExporter = {
    export(
      spans: ReadableSpan[],
      resultCallback: (result: ExportResult) => void,
    ): void {
      innerExporter.export(spans.map(redactSpan), resultCallback);
    },
    shutdown(): Promise<void> {
      return innerExporter.shutdown();
    },
  };
  if (typeof innerExporter.forceFlush === 'function') {
    wrapper.forceFlush = (): Promise<void> =>
      innerExporter.forceFlush ? innerExporter.forceFlush() : Promise.resolve();
  }
  return wrapper;
}

/**
 * Tracing is enabled when OTEL_ENABLED is truthy, OR when an OTLP endpoint is
 * configured. Setting OTEL_ENABLED=false explicitly disables it regardless of endpoint.
 */
export function isTracingEnabled(): boolean {
  // APSO_TELEMETRY=off always wins, even on Apso-hosted deploys.
  const kill = (process.env.APSO_TELEMETRY || '').trim().toLowerCase();
  if (kill === 'off' || kill === 'false' || kill === '0' || kill === 'no')
    return false;
  const flag = (process.env.OTEL_ENABLED || '').trim().toLowerCase();
  if (flag === 'false' || flag === '0' || flag === 'no') return false;
  if (isTruthyFlag(process.env.OTEL_ENABLED)) return true;
  // No explicit flag: enable only if an OTLP endpoint is configured.
  return Boolean((process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim());
}

let sdk: NodeSDK | undefined;

export function startTracing(): void {
  if (sdk) return; // already started
  if (!isTracingEnabled()) {
    // Safe default: no-op. Nothing is exported, nothing can block startup.
    return;
  }

  const pkg = getPackageMeta();
  // OTEL_SERVICE_NAME is the OTel-specific override; otherwise fall back to the
  // shared resolver (.apsorc serviceName → APP_NAME → package name).
  const serviceName =
    (process.env.OTEL_SERVICE_NAME || '').trim() ||
    getServiceName('apso-service');

  const resource = new Resource({
    [ATTR_SERVICE_NAME]: serviceName,
    ...getIdentityAttributes(),
    ...(pkg.version ? { [ATTR_SERVICE_VERSION]: pkg.version } : {}),
  });

  // OTLP HTTP exporter. Endpoint comes from OTEL_EXPORTER_OTLP_ENDPOINT
  // (the SDK reads it automatically), pointed at an OpenTelemetry Collector or
  // a Grafana Cloud OTLP endpoint. Not hardwired to any Apso URL.
  const traceExporter = wrapTraceExporter(new OTLPTraceExporter());

  sdk = new NodeSDK({
    resource,
    traceExporter,
    instrumentations: [
      getNodeAutoInstrumentations({
        // Filesystem spans are noisy and rarely useful; disable by default.
        '@opentelemetry/instrumentation-fs': { enabled: false },
        // Do not record bound query parameter values by default.
        '@opentelemetry/instrumentation-pg': {
          enhancedDatabaseReporting: false,
        },
      }),
    ],
  });

  try {
    sdk.start();
    // eslint-disable-next-line no-console
    console.log(
      `[otel] tracing enabled (service.name=${serviceName}, endpoint=${
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT ||
        'default http://localhost:4318'
      })`,
    );
  } catch (err) {
    // Never let telemetry setup take down the app.
    // eslint-disable-next-line no-console
    console.error(
      '[otel] failed to start tracing; continuing without it:',
      err,
    );
    sdk = undefined;
  }
}

/**
 * Flush and shut the SDK down. Wired to SIGTERM/SIGINT so in-flight spans are
 * exported before the process exits. No-op if tracing was never started.
 */
export async function shutdownTracing(): Promise<void> {
  if (!sdk) return;
  try {
    await sdk.shutdown();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[otel] error during tracing shutdown:', err);
  } finally {
    sdk = undefined;
  }
}

// Start immediately on import so instrumentation is in place before Nest and
// the instrumented libraries (http, pg, typeorm) are required.
startTracing();

// Graceful shutdown: flush spans on termination signals.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void shutdownTracing().finally(() => {
      // Re-raise default behaviour so the process still exits.
      process.kill(process.pid, signal);
    });
  });
}
