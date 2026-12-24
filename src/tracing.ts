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
import { NodeSDK, tracing } from '@opentelemetry/sdk-node';
import type { api, core } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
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
type Link = api.Link;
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
  'db.postgresql.plan',
  'db.mysql.values',
]);
const DB_QUERY_PARAM_PREFIX = 'db.query.parameter.';
const DB_INSTRUMENTATION_PATTERN =
  /^@opentelemetry\/instrumentation-(pg|knex|mysql2?|mongodb|mongoose|ioredis|redis)/;

const ERROR_NAME_ATTRIBUTES = [
  'http.error_name',
  'grpc.error_name',
  'dns.error_name',
  'error.type',
  'exception.type',
] as const;

const ERROR_MESSAGE_ATTRIBUTES = [
  'http.error_message',
  'grpc.error_message',
  'dns.error_message',
  'exception.message',
  'error.message',
] as const;

const STRIPPED_ERROR_ATTRIBUTES = new Set<string>([
  ...ERROR_MESSAGE_ATTRIBUTES,
  'exception.stacktrace',
]);

const TYPEORM_ERROR_NAMES = [
  'AlreadyHasActiveConnectionError',
  'CannotAttachTreeChildrenEntityError',
  'CannotConnectAlreadyConnectedError',
  'CannotCreateEntityIdMapError',
  'CannotDetermineEntityError',
  'CannotExecuteNotConnectedError',
  'CannotGetEntityManagerNotConnectedError',
  'CannotReflectMethodParameterTypeError',
  'CircularRelationsError',
  'ColumnTypeUndefinedError',
  'ConnectionIsNotSetError',
  'ConnectionNotFoundError',
  'CustomRepositoryCannotInheritRepositoryError',
  'CustomRepositoryDoesNotHaveEntityError',
  'CustomRepositoryNotFoundError',
  'DataTypeNotSupportedError',
  'DriverOptionNotSetError',
  'DriverPackageNotInstalledError',
  'EntityMetadataNotFoundError',
  'EntityNotFoundError',
  'EntityPropertyNotFoundError',
  'FindRelationsNotFoundError',
  'ForbiddenTransactionModeOverrideError',
  'InitializedRelationError',
  'InsertValuesMissingError',
  'LimitOnUpdateNotSupportedError',
  'LockNotSupportedOnGivenDriverError',
  'MetadataAlreadyExistsError',
  'MetadataWithSuchNameAlreadyExistsError',
  'MissingDeleteDateColumnError',
  'MissingDriverError',
  'MissingJoinColumnError',
  'MissingJoinTableError',
  'MissingPrimaryColumnError',
  'MustBeEntityError',
  'NestedSetMultipleRootError',
  'NoConnectionForRepositoryError',
  'NoConnectionOptionError',
  'NoNeedToReleaseEntityManagerError',
  'NoVersionOrUpdateDateColumnError',
  'OffsetWithoutLimitNotSupportedError',
  'OptimisticLockCanNotBeUsedError',
  'OptimisticLockVersionMismatchError',
  'PersistedEntityNotFoundError',
  'PessimisticLockTransactionRequiredError',
  'PrimaryColumnCannotBeNullableError',
  'QueryFailedError',
  'QueryRunnerAlreadyReleasedError',
  'QueryRunnerProviderAlreadyReleasedError',
  'RepositoryNotTreeError',
  'ReturningStatementNotSupportedError',
  'SubjectRemovedAndUpdatedError',
  'SubjectWithoutIdentifierError',
  'TransactionAlreadyStartedError',
  'TransactionNotStartedError',
  'TreeRepositoryNotSupportedError',
  'TypeORMError',
  'UpdateValuesMissingError',
  'UsingJoinColumnIsNotAllowedError',
  'UsingJoinColumnOnlyOnOneSideAllowedError',
  'UsingJoinTableIsNotAllowedError',
  'UsingJoinTableOnlyOnOneSideAllowedError',
] as const;

const DB_ERROR_NAMES = new Set<string>([
  ...TYPEORM_ERROR_NAMES,
  'DatabaseError',
  'PgError',
]);

// PostgreSQL SQLSTATE 5-char codes (00..72, F0, HV, P0, XX); excludes Node errno codes like EPIPE/EPERM.
const PG_SQLSTATE_PATTERN =
  /^(?:0[012389ABFLOPZ]|2[0-8BDF]|3[489BDF]|4[024]|5[34578]|72|F0|HV|P0|XX)[0-9A-Z]{3}$/;

// Explicit DB error message prefixes/messages that identify a DB error even
// when propagated as a generic Error (e.g. pg prepared-statement conflicts or
// re-wrapped DB errors).
const UNAMBIGUOUS_DB_ERROR_MESSAGE_PATTERNS = [
  /^(?:QueryFailedError|TypeORMError|EntityNotFoundError|EntityPropertyNotFoundError|DatabaseError|PgError):/,
  /^Could not find any entity of type "[^"]+" matching:/,
  /^Prepared statements must be unique - '.*' was used for a different statement$/,
  /^Invalid filter value or operator for the column type:/,
  /^Unknown column '[^']+' in query$/,
  /^column (?:"(?:[^"]|"")+"|[^\s".]+)(?:\.(?:"(?:[^"]|"")+"|[^\s".]+))*(?: of relation (?:"(?:[^"]|"")+"|[^\s".]+)(?:\.(?:"(?:[^"]|"")+"|[^\s".]+))*| named in key)? does not exist$/i,
  /^table "(?:[^"]|"")+" does not have a column named "(?:[^"]|"")+"$/i,
  /^record "(?:[^"]|"")+" has no field "(?:[^"]|"")+"$/i,
  /\binvalid input syntax for type\b/i,
  /\binvalid input value for enum\b/i,
  /\bdate\/time field value out of range:/i,
  /\bvalue too long for type\b/i,
  /\bmalformed (?:array|record|range) literal:/i,
  /\binvalid byte sequence for encoding\b/i,
  /\bis out of range for type\b/i,
  /\binvalid value "[^"]*" for "[^"]+"/i,
];

// PostgreSQL constraint error phrases used only when no exception/error type
// metadata is present on the span or event.
const FALLBACK_DB_ERROR_MESSAGE_PATTERNS = [
  /\bKey \([^)]+\)=\([^)]*\) (?:already exists|is not present in table)\b/,
  /\bduplicate key value violates unique constraint\b/i,
  /\bviolates (?:foreign key|unique|not-null|check|exclusion) constraint\b/i,
];

const DB_DRIVER_FRAME_PATTERN =
  /[\\/]node_modules[\\/](?:pg|pg-protocol|pg-pool|mysql|mysql2|typeorm|knex|@electric-sql[\\/]pglite)[\\/]/;
// Matches errors re-thrown from @apso/crud-typeorm's TypeOrmCrudService.run()
// Postgres error wrapper (42703/42883/22*) without matching non-DB validation
// or NotFoundException throws from other TypeOrmCrudService methods.
const CRUD_TYPEORM_DB_WRAPPER_FRAME_PATTERN =
  /^\s+at\s+(?:async\s+)?(?:[\w$]+\.)?run(?:\s+\[as\s+[^\]]+\])?\s+\([^)\r\n]*[\\/]node_modules[\\/]@apso[\\/]crud-typeorm[\\/]/;

const PG_QUERY_PREFIX = 'pg.query:';
const SAFE_DB_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SAFE_GENERIC_DB_SPAN_NAME_PATTERN =
  /^[A-Za-z][A-Za-z0-9_]*(?:[.-][A-Za-z_][A-Za-z0-9_]*)*$/;
const MYSQL_INSTRUMENTATION_PATTERN =
  /^@opentelemetry\/instrumentation-mysql2?$/;
const MYSQL_DB_SYSTEMS = new Set(['mysql', 'mysql2', 'mariadb']);
const SAFE_SQL_VERBS = new Set([
  'ABORT',
  'ALTER',
  'ANALYZE',
  'BEGIN',
  'CALL',
  'CHECKPOINT',
  'CLOSE',
  'CLUSTER',
  'COMMENT',
  'COMMIT',
  'COPY',
  'CREATE',
  'DEALLOCATE',
  'DECLARE',
  'DELETE',
  'DESC',
  'DESCRIBE',
  'DISCARD',
  'DO',
  'DROP',
  'END',
  'EXECUTE',
  'EXPLAIN',
  'FETCH',
  'FLUSH',
  'GRANT',
  'HANDLER',
  'HELP',
  'IMPORT',
  'INSERT',
  'KILL',
  'LISTEN',
  'LOAD',
  'LOCK',
  'MERGE',
  'MOVE',
  'NOTIFY',
  'OPTIMIZE',
  'PING',
  'PRAGMA',
  'PREPARE',
  'PURGE',
  'REASSIGN',
  'REFRESH',
  'REINDEX',
  'RELEASE',
  'RENAME',
  'REPAIR',
  'REPLACE',
  'RESET',
  'REVOKE',
  'ROLLBACK',
  'SAVEPOINT',
  'SECURITY',
  'SELECT',
  'SET',
  'SHOW',
  'START',
  'TABLE',
  'TRUNCATE',
  'UNLISTEN',
  'UNLOCK',
  'UPDATE',
  'UPSERT',
  'USE',
  'VACUUM',
  'VALUES',
  'WITH',
  'XA',
]);

const DB_ERROR_SPANS_KEY = Symbol.for('apso.tracing.dbErrorSpans');
const DB_ERROR_EVENTS_KEY = Symbol.for('apso.tracing.dbErrorEvents');
const SPAN_ADD_EVENT_PATCHED_KEY = Symbol.for('apso.tracing.addEventPatched');
const SPAN_RECORD_EXCEPTION_PATCHED_KEY = Symbol.for(
  'apso.tracing.recordExceptionPatched',
);

const MAX_EXCEPTION_CAUSE_DEPTH = 6;
const MAX_EXCEPTION_CAUSE_NODES = 24;

type GlobalWithDbErrorTracking = typeof globalThis & {
  [DB_ERROR_SPANS_KEY]?: WeakSet<object>;
  [DB_ERROR_EVENTS_KEY]?: WeakSet<object>;
};

function getDbErrorSpans(): WeakSet<object> {
  const g = globalThis as GlobalWithDbErrorTracking;
  if (!g[DB_ERROR_SPANS_KEY]) {
    g[DB_ERROR_SPANS_KEY] = new WeakSet<object>();
  }
  return g[DB_ERROR_SPANS_KEY];
}

function getDbErrorEvents(): WeakSet<object> {
  const g = globalThis as GlobalWithDbErrorTracking;
  if (!g[DB_ERROR_EVENTS_KEY]) {
    g[DB_ERROR_EVENTS_KEY] = new WeakSet<object>();
  }
  return g[DB_ERROR_EVENTS_KEY];
}

function isTrackedDbErrorSpan(span: ReadableSpan): boolean {
  const tracked = getDbErrorSpans();
  let cur: object | null = span;
  while (cur && cur !== Object.prototype) {
    if (tracked.has(cur)) return true;
    cur = Object.getPrototypeOf(cur) as object | null;
  }
  return false;
}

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

function isSensitiveAttribute(key: string, stripErrors: boolean): boolean {
  return (
    STRIPPED_DB_ATTRIBUTES.has(key) ||
    key.startsWith(DB_QUERY_PARAM_PREFIX) ||
    (stripErrors && STRIPPED_ERROR_ATTRIBUTES.has(key))
  );
}

function redactAttributes(
  attributes: Attributes,
  stripErrors: boolean,
): Attributes {
  let changed = false;
  const cleaned: Attributes = {};
  for (const key of Object.keys(attributes)) {
    if (isSensitiveAttribute(key, stripErrors)) {
      changed = true;
      continue;
    }
    cleaned[key] = attributes[key];
  }
  return changed ? cleaned : attributes;
}

function getInstrumentationScopeName(span: ReadableSpan): string {
  const scoped = span as SpanWithOptionalScope;
  return (
    scoped.instrumentationLibrary?.name ??
    scoped.instrumentationScope?.name ??
    ''
  );
}

function hasDbAttributes(attributes: Attributes): boolean {
  for (const key of Object.keys(attributes)) {
    if (key.startsWith('db.')) return true;
  }
  return false;
}

function isDatabaseSpan(span: ReadableSpan): boolean {
  return (
    hasDbAttributes(span.attributes) ||
    DB_INSTRUMENTATION_PATTERN.test(getInstrumentationScopeName(span))
  );
}

function isMysqlSpan(span: ReadableSpan): boolean {
  if (MYSQL_INSTRUMENTATION_PATTERN.test(getInstrumentationScopeName(span))) {
    return true;
  }
  const dbSystem =
    span.attributes['db.system'] ?? span.attributes['db.system.name'];
  return (
    typeof dbSystem === 'string' &&
    MYSQL_DB_SYSTEMS.has(dbSystem.trim().toLowerCase())
  );
}

function isDbErrorTypeName(
  rawType: string,
  allowLowercasePgError = false,
): boolean {
  const trimmed = rawType.trim();
  if (!trimmed) return false;
  // pg-protocol and PGlite DatabaseError set Error.name to lowercase 'error'
  // on exception events and stack traces, not on generic OTel error.type.
  if (allowLowercasePgError && trimmed === 'error') return true;
  if (PG_SQLSTATE_PATTERN.test(trimmed)) return true;
  const baseName = trimmed.includes('.')
    ? trimmed.slice(trimmed.lastIndexOf('.') + 1)
    : trimmed;
  return DB_ERROR_NAMES.has(trimmed) || DB_ERROR_NAMES.has(baseName);
}

function extractErrorNameFromStack(stack: string): string | undefined {
  const firstLine = stack.split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) return undefined;
  const colonIdx = firstLine.indexOf(':');
  const candidate = (
    colonIdx === -1 ? firstLine : firstLine.slice(0, colonIdx)
  ).trim();
  return /^[A-Za-z0-9_.$]+$/.test(candidate) ? candidate : undefined;
}

function isTopFrameFromDbDriver(stack: string): boolean {
  const lines = stack.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s+at\s+/.test(line)) {
      return (
        DB_DRIVER_FRAME_PATTERN.test(line) ||
        CRUD_TYPEORM_DB_WRAPPER_FRAME_PATTERN.test(line)
      );
    }
  }
  return false;
}

function isUnambiguousDbErrorMessage(message: unknown): boolean {
  if (typeof message !== 'string' || message.length === 0) return false;
  return UNAMBIGUOUS_DB_ERROR_MESSAGE_PATTERNS.some((pattern) =>
    pattern.test(message),
  );
}

function isFallbackDbErrorMessage(message: unknown): boolean {
  if (typeof message !== 'string' || message.length === 0) return false;
  return FALLBACK_DB_ERROR_MESSAGE_PATTERNS.some((pattern) =>
    pattern.test(message),
  );
}

function isSpecificErrorNameAttribute(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  // Generic "Error" / "error" (such as `exception.type = "Error"` from
  // `new Error(...)` or OTel `error.type = "error"`) does not identify a
  // specific non-DB error class and must not suppress fallback DB constraint matching.
  return trimmed.toLowerCase() !== 'error';
}

function hasErrorNameAttribute(attrs: Attributes): boolean {
  for (const key of ERROR_NAME_ATTRIBUTES) {
    const raw = attrs[key];
    if (typeof raw === 'string' && isSpecificErrorNameAttribute(raw)) {
      return true;
    }
  }
  return false;
}

function isDbErrorAttributes(
  attrs: Attributes,
  hasExternalErrorType = false,
): boolean {
  if (hasDbAttributes(attrs)) {
    return true;
  }

  let hasErrorType = hasExternalErrorType;
  for (const key of ERROR_NAME_ATTRIBUTES) {
    const rawErrorType = attrs[key];
    if (typeof rawErrorType === 'string' && rawErrorType.trim().length > 0) {
      if (isSpecificErrorNameAttribute(rawErrorType)) {
        hasErrorType = true;
      }
      const allowLowercasePgError = key !== 'error.type';
      if (isDbErrorTypeName(rawErrorType, allowLowercasePgError)) {
        return true;
      }
    }
  }

  const rawStack = attrs['exception.stacktrace'];
  if (typeof rawStack === 'string') {
    const stackErrorName = extractErrorNameFromStack(rawStack);
    if (stackErrorName && isDbErrorTypeName(stackErrorName, true)) {
      return true;
    }
    if (isTopFrameFromDbDriver(rawStack)) {
      return true;
    }
  }

  for (const key of ERROR_MESSAGE_ATTRIBUTES) {
    if (isUnambiguousDbErrorMessage(attrs[key])) {
      return true;
    }
  }

  if (!hasErrorType) {
    for (const key of ERROR_MESSAGE_ATTRIBUTES) {
      if (isFallbackDbErrorMessage(attrs[key])) {
        return true;
      }
    }
  }

  return false;
}

function isDbExceptionObject(exception: unknown): boolean {
  const visited = new Set<unknown>();
  const queue: Array<{ value: unknown; depth: number }> = [
    { value: exception, depth: 0 },
  ];
  let inspected = 0;

  while (queue.length > 0 && inspected < MAX_EXCEPTION_CAUSE_NODES) {
    const item = queue.shift();
    if (!item) break;
    const { value, depth } = item;
    if (value === null || value === undefined) continue;
    if (typeof value === 'string') {
      if (
        isUnambiguousDbErrorMessage(value) ||
        isFallbackDbErrorMessage(value)
      ) {
        return true;
      }
      continue;
    }
    if (typeof value !== 'object') continue;
    if (visited.has(value)) continue;
    visited.add(value);
    inspected++;

    const err = value as Record<string, unknown>;
    let name: unknown;
    let code: unknown;
    let message: unknown;
    let stack: unknown;
    let driverError: unknown;
    let query: unknown;
    let parameters: unknown;
    let params: unknown;
    let severity: unknown;
    let sqlState: unknown;
    let sqlMessage: unknown;
    let sql: unknown;
    let hasPgWireMeta = false;
    let cause: unknown;
    let originalError: unknown;
    let parent: unknown;
    let original: unknown;
    let innerError: unknown;
    let errors: unknown;

    try {
      name = err.name;
      code = err.code;
      message = err.message;
      stack = err.stack;
      driverError = err.driverError;
      query = err.query;
      parameters = err.parameters;
      params = err.params;
      severity = err.severity;
      sqlState = err.sqlState;
      sqlMessage = err.sqlMessage;
      sql = err.sql;
      hasPgWireMeta =
        typeof severity === 'string' &&
        (typeof err.routine === 'string' ||
          typeof err.position === 'string' ||
          typeof err.detail === 'string' ||
          typeof err.schema === 'string' ||
          typeof err.table === 'string' ||
          typeof err.constraint === 'string' ||
          typeof err.file === 'string');
      cause = err.cause;
      originalError = err.originalError;
      parent = err.parent;
      original = err.original;
      innerError = err.innerError;
      errors = err.errors;
    } catch {
      continue;
    }

    if (typeof name === 'string' && isDbErrorTypeName(name, true)) {
      return true;
    }
    if (typeof code === 'string' && isDbErrorTypeName(code, false)) {
      return true;
    }
    if (
      typeof sqlState === 'string' ||
      typeof sqlMessage === 'string' ||
      typeof sql === 'string'
    ) {
      return true;
    }
    if (driverError !== undefined && driverError !== null) {
      return true;
    }
    if (
      typeof query === 'string' &&
      (Array.isArray(parameters) || Array.isArray(params))
    ) {
      return true;
    }
    if (hasPgWireMeta) {
      return true;
    }
    if (typeof stack === 'string') {
      const stackErrorName = extractErrorNameFromStack(stack);
      if (stackErrorName && isDbErrorTypeName(stackErrorName, true)) {
        return true;
      }
      if (isTopFrameFromDbDriver(stack)) {
        return true;
      }
    }
    if (typeof message === 'string') {
      if (isUnambiguousDbErrorMessage(message)) {
        return true;
      }
      const hasSpecificType =
        (typeof name === 'string' && isSpecificErrorNameAttribute(name)) ||
        (typeof code === 'string' && isSpecificErrorNameAttribute(code));
      if (!hasSpecificType && isFallbackDbErrorMessage(message)) {
        return true;
      }
    }

    if (depth < MAX_EXCEPTION_CAUSE_DEPTH) {
      for (const wrapped of [
        cause,
        driverError,
        originalError,
        parent,
        original,
        innerError,
      ]) {
        if (wrapped !== undefined && wrapped !== null) {
          queue.push({ value: wrapped, depth: depth + 1 });
        }
      }
      if (Array.isArray(errors)) {
        for (const inner of errors) {
          queue.push({ value: inner, depth: depth + 1 });
        }
      }
    }
  }

  return false;
}

function isDbErrorEvent(event: TimedEvent): boolean {
  if (event.name !== 'exception') return false;
  if (getDbErrorEvents().has(event)) return true;
  if (!event.attributes) return false;
  return isDbErrorAttributes(event.attributes);
}

function hasPropagatedDbError(span: ReadableSpan): boolean {
  if (isTrackedDbErrorSpan(span)) {
    return true;
  }
  const exceptionEvents = span.events.filter((e) => e.name === 'exception');
  if (exceptionEvents.some(isDbErrorEvent)) {
    return true;
  }

  const hasEventErrorType = exceptionEvents.some(
    (e) => e.attributes !== undefined && hasErrorNameAttribute(e.attributes),
  );
  if (isDbErrorAttributes(span.attributes, hasEventErrorType)) {
    return true;
  }

  if (isUnambiguousDbErrorMessage(span.status.message)) {
    return true;
  }
  const hasErrorType =
    hasEventErrorType || hasErrorNameAttribute(span.attributes);
  if (!hasErrorType && isFallbackDbErrorMessage(span.status.message)) {
    return true;
  }
  return false;
}

/**
 * The prototype of the SDK span class. @opentelemetry/sdk-trace 2.x does not
 * export the class, so take the prototype from a span that a provider with no
 * span processor creates. The always-on sampler makes it a recording span.
 */
function getSdkSpanPrototype(): object | undefined {
  const Provider = tracing?.BasicTracerProvider;
  const Sampler = tracing?.AlwaysOnSampler;
  if (typeof Provider !== 'function' || typeof Sampler !== 'function') {
    return undefined;
  }
  try {
    const provider = new Provider({ sampler: new Sampler() });
    const span = provider.getTracer('apso-span-prototype').startSpan('prototype');
    span.end();
    const proto = Object.getPrototypeOf(span);
    return proto && proto !== Object.prototype ? proto : undefined;
  } catch {
    return undefined;
  }
}

function installDbErrorEventTracker(): void {
  const spanProto = getSdkSpanPrototype() as
    | {
        addEvent?: (
          name: string,
          attributesOrStartTime?: Attributes | api.TimeInput,
          startTime?: api.TimeInput,
        ) => unknown;
        recordException?: (
          exception: api.Exception,
          time?: api.TimeInput,
        ) => void;
        events?: TimedEvent[];
        droppedEventsCount?: number;
        isRecording?: () => boolean;
        [SPAN_ADD_EVENT_PATCHED_KEY]?: boolean;
        [SPAN_RECORD_EXCEPTION_PATCHED_KEY]?: boolean;
      }
    | undefined;
  if (!spanProto) {
    return;
  }
  if (
    typeof spanProto.addEvent === 'function' &&
    !spanProto[SPAN_ADD_EVENT_PATCHED_KEY]
  ) {
    const origAddEvent = spanProto.addEvent;
    spanProto[SPAN_ADD_EVENT_PATCHED_KEY] = true;
    spanProto.addEvent = function patchedAddEvent(
      name: string,
      attributesOrStartTime?: Attributes | api.TimeInput,
      startTime?: api.TimeInput,
    ): unknown {
      if (
        name === 'exception' &&
        (!this.isRecording || this.isRecording()) &&
        attributesOrStartTime &&
        typeof attributesOrStartTime === 'object' &&
        !Array.isArray(attributesOrStartTime) &&
        !(attributesOrStartTime instanceof Date) &&
        isDbErrorAttributes(attributesOrStartTime as Attributes)
      ) {
        getDbErrorSpans().add(this);
      }
      return origAddEvent.call(this, name, attributesOrStartTime, startTime);
    };
  }
  if (
    typeof spanProto.recordException === 'function' &&
    !spanProto[SPAN_RECORD_EXCEPTION_PATCHED_KEY]
  ) {
    const origRecordException = spanProto.recordException;
    spanProto[SPAN_RECORD_EXCEPTION_PATCHED_KEY] = true;
    spanProto.recordException = function patchedRecordException(
      exception: api.Exception,
      time?: api.TimeInput,
    ): void {
      const recording = !this.isRecording || this.isRecording();
      const isDbErr = recording && isDbExceptionObject(exception);
      const prevLastEvent =
        isDbErr && Array.isArray(this.events) && this.events.length > 0
          ? this.events[this.events.length - 1]
          : undefined;
      const prevDropped =
        isDbErr && typeof this.droppedEventsCount === 'number'
          ? this.droppedEventsCount
          : 0;
      const result = origRecordException.call(this, exception, time);
      if (isDbErr) {
        const lastEvent =
          Array.isArray(this.events) && this.events.length > 0
            ? this.events[this.events.length - 1]
            : undefined;
        const eventPushed =
          lastEvent !== undefined &&
          lastEvent !== prevLastEvent &&
          lastEvent.name === 'exception';
        if (eventPushed) {
          getDbErrorEvents().add(lastEvent);
        }
        const eventDropped =
          typeof this.droppedEventsCount === 'number' &&
          this.droppedEventsCount > prevDropped;
        if (eventPushed || eventDropped) {
          getDbErrorSpans().add(this);
        }
      }
      return result;
    };
  }
}

installDbErrorEventTracker();

function redactStatus(status: SpanStatus): SpanStatus {
  return status.message === undefined ? status : { code: status.code };
}

function redactEvents(events: TimedEvent[], isDb: boolean): TimedEvent[] {
  let changed = false;
  const cleaned = events.map((event) => {
    if (!event.attributes) return event;
    const stripEventErrors = isDb || isDbErrorEvent(event);
    const nextAttrs = redactAttributes(event.attributes, stripEventErrors);
    if (nextAttrs === event.attributes) return event;
    changed = true;
    return { ...event, attributes: nextAttrs };
  });
  return changed ? cleaned : events;
}

function redactLinks(links: Link[], isDb: boolean): Link[] {
  if (!links || links.length === 0) return links;
  let changed = false;
  const cleaned = links.map((link) => {
    if (!link.attributes) return link;
    const stripLinkErrors = isDb || isDbErrorAttributes(link.attributes);
    const nextAttrs = redactAttributes(link.attributes, stripLinkErrors);
    if (nextAttrs === link.attributes) return link;
    changed = true;
    return { ...link, attributes: nextAttrs };
  });
  return changed ? cleaned : links;
}

function splitPgQueryName(
  rest: string,
  attributes: Attributes,
): { token: string; dbSuffix: string } {
  const rawDbName = attributes['db.name'] ?? attributes['db.namespace'];
  if (typeof rawDbName === 'string' && rawDbName.length > 0) {
    const suffix = ` ${rawDbName}`;
    if (rest.endsWith(suffix) && SAFE_DB_NAME_PATTERN.test(rawDbName)) {
      return {
        token: rest.slice(0, rest.length - suffix.length),
        dbSuffix: suffix,
      };
    }
  }
  return { token: rest, dbSuffix: '' };
}

function extractSafeSqlVerb(text: string): string | undefined {
  const match = text.match(
    /^\s*([A-Za-z]+)(?:$|[\s(;\-/*+'"~!|&^#%<>=,?[\]{}:@\\]|\.\d)/,
  );
  if (!match) return undefined;
  const upper = match[1].toUpperCase();
  return SAFE_SQL_VERBS.has(upper) ? upper : undefined;
}

function sanitizeDbSpanName(span: ReadableSpan): string {
  if (span.name.startsWith(PG_QUERY_PREFIX)) {
    const rest = span.name.slice(PG_QUERY_PREFIX.length);
    const { token, dbSuffix } = splitPgQueryName(rest, span.attributes);
    const hasPreparedPlan =
      typeof span.attributes['db.postgresql.plan'] === 'string' &&
      span.attributes['db.postgresql.plan'].length > 0;
    if (hasPreparedPlan) {
      return `${PG_QUERY_PREFIX}QUERY${dbSuffix}`;
    }
    const verb = extractSafeSqlVerb(token) ?? 'QUERY';
    return `${PG_QUERY_PREFIX}${verb}${dbSuffix}`;
  }
  if (isMysqlSpan(span)) {
    return extractSafeSqlVerb(span.name) ?? 'QUERY';
  }
  if (SAFE_GENERIC_DB_SPAN_NAME_PATTERN.test(span.name)) {
    return span.name;
  }
  return extractSafeSqlVerb(span.name) ?? 'db.query';
}

function redactSpan(span: ReadableSpan): ReadableSpan {
  const isDb = isDatabaseSpan(span);
  const stripErrors = isDb || hasPropagatedDbError(span);

  const nextAttributes = redactAttributes(span.attributes, stripErrors);
  const nextStatus = stripErrors ? redactStatus(span.status) : span.status;
  const nextEvents = redactEvents(span.events, isDb);
  const nextLinks = redactLinks(span.links, isDb);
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
  if (nextLinks !== span.links) {
    descriptors.links = {
      value: nextLinks,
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
  installDbErrorEventTracker();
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

  const resource = resourceFromAttributes({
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
        // Never collect bound query parameter values on pg spans.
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
