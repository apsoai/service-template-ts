import Module = require('module');
import * as path from 'path';
import { api, core, tracing } from '@opentelemetry/sdk-node';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import {
  EntityNotFoundError,
  EntityPropertyNotFoundError,
  QueryFailedError,
  TypeORMError,
} from 'typeorm';
import * as typeorm from 'typeorm';
import { DatabaseError as PgDatabaseError } from 'pg';
import { GraphQLError } from 'graphql';
import { TypeOrmCrudService } from '@apso/crud-typeorm';
import { isSqlCaptureEnabled, wrapTraceExporter } from './tracing';

const { SpanStatusCode } = api;
const { ExportResultCode } = core;
const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } =
  tracing;

type ReadableSpan = tracing.ReadableSpan;
type SpanExporter = tracing.SpanExporter;

interface StubPgClient {
  _queryable: boolean;
  _Promise: PromiseConstructor;
  _queryQueue: Array<{
    handleReadyForQuery: (conn: unknown) => void;
    handleError: (err: Error, conn: unknown) => void;
  }>;
  _pulseQueryQueue: () => void;
  connection: unknown;
  connectionParameters: { database?: string };
  query: (
    textOrConfig: string | Record<string, unknown>,
    values?: unknown[],
  ) => Promise<unknown>;
}

function isHrTimeOnOrAfter(a: [number, number], b: [number, number]): boolean {
  return a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1]);
}

function isHrTimeNonNegative(t: [number, number]): boolean {
  return t[0] > 0 || (t[0] === 0 && t[1] >= 0);
}

function serializeToOtlpJson(spans: ReadableSpan[]): string {
  const bytes = JsonTraceSerializer.serializeRequest(spans);
  return Buffer.from(bytes ?? []).toString('utf8');
}

function setupWrappedPipeline(captureSql?: boolean): {
  mem: tracing.InMemorySpanExporter;
  wrapped: SpanExporter;
  provider: tracing.BasicTracerProvider;
  rawSpans: ReadableSpan[];
} {
  const mem = new InMemorySpanExporter();
  const rawSpans: ReadableSpan[] = [];
  const wrapped =
    captureSql === undefined
      ? wrapTraceExporter(mem)
      : wrapTraceExporter(mem, captureSql);
  const capturingExporter: SpanExporter = {
    export(spans, cb) {
      rawSpans.push(...spans);
      wrapped.export(spans, cb);
    },
    shutdown() {
      return wrapped.shutdown();
    },
    forceFlush() {
      return wrapped.forceFlush ? wrapped.forceFlush() : Promise.resolve();
    },
  };
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(capturingExporter)],
  });
  return { mem, wrapped, provider, rawSpans };
}

const sharedPgInstrumentation = new PgInstrumentation({
  enhancedDatabaseReporting: false,
});
let sharedPgModule:
  | { Client: new (opts: Record<string, unknown>) => StubPgClient }
  | undefined;

function loadPgWithRequireHook(): {
  Client: new (opts: Record<string, unknown>) => StubPgClient;
} {
  const Mod = Module as unknown as {
    new (id: string): {
      filename: string;
      paths: string[];
      require: (id: string) => unknown;
    };
    _nodeModulePaths: (dir: string) => string[];
  };
  const loader = new Mod(__filename);
  loader.filename = __filename;
  loader.paths = Mod._nodeModulePaths(path.dirname(__filename));
  return loader.require('pg') as {
    Client: new (opts: Record<string, unknown>) => StubPgClient;
  };
}

async function runWithPgInstrumentation(
  provider: tracing.BasicTracerProvider,
  fn: (createClient: (nextError?: Error) => StubPgClient) => Promise<void>,
): Promise<void> {
  const unregister = registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [sharedPgInstrumentation],
  });
  sharedPgInstrumentation.enable();
  sharedPgInstrumentation.setTracerProvider(provider);

  if (!sharedPgModule) {
    sharedPgModule = loadPgWithRequireHook();
  }
  const ClientCtor = sharedPgModule.Client;

  try {
    const createClient = (nextError?: Error): StubPgClient => {
      const client = new ClientCtor({
        database: 'appdb',
        host: 'localhost',
        port: 5432,
        user: 'apso',
      });
      client._queryable = true;
      client._Promise = Promise;
      client._pulseQueryQueue = function () {
        while (this._queryQueue.length > 0) {
          const q = this._queryQueue.shift();
          if (!q) continue;
          process.nextTick(() => {
            if (nextError) {
              q.handleError(nextError, this.connection);
            } else {
              q.handleReadyForQuery(this.connection);
            }
          });
        }
      };
      return client;
    };

    await fn(createClient);
    await provider.forceFlush();
  } finally {
    unregister();
  }
}

describe('tracing SQL statement redaction', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.APSO_TRACE_SQL;
    delete process.env.OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT;
    delete process.env.OTEL_SPAN_EVENT_COUNT_LIMIT;
    delete process.env.OTEL_ENABLED;
    delete process.env.APSO_TELEMETRY;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('[53.1] strips db.statement, db.query.text, and bound parameter attributes from exported database spans by default', async () => {
    expect(isSqlCaptureEnabled()).toBe(false);
    const { mem, provider } = setupWrappedPipeline();

    await runWithPgInstrumentation(provider, async (createClient) => {
      const client = createClient();
      await client.query(
        "SELECT * FROM users WHERE email = 'alice@example.com'",
      );
      await client.query('SELECT * FROM users WHERE email = $1', [
        'alice@example.com',
      ]);

      const synthTracer = provider.getTracer('synthetic-db');
      const synthSpan = synthTracer.startSpan('db.query', {
        attributes: {
          'db.system.name': 'postgresql',
          'db.query.text':
            "SELECT * FROM users WHERE email = 'alice@example.com'",
          'db.postgresql.values': ['alice@example.com'],
          'db.query.parameter.0': 'alice@example.com',
        },
      });
      synthSpan.end();
    });

    const exported = mem.getFinishedSpans();
    expect(exported).toHaveLength(3);
    const pgSpans = exported.filter(
      (s) =>
        s.instrumentationScope.name === '@opentelemetry/instrumentation-pg',
    );
    const synthSpans = exported.filter(
      (s) => s.instrumentationScope.name === 'synthetic-db',
    );
    expect(pgSpans).toHaveLength(2);
    expect(synthSpans).toHaveLength(1);
    expect(synthSpans[0].attributes['db.system.name']).toBe('postgresql');

    for (const span of exported) {
      expect(span.attributes).not.toHaveProperty(['db.statement']);
      expect(span.attributes).not.toHaveProperty(['db.query.text']);
      expect(span.attributes).not.toHaveProperty(['db.postgresql.values']);
      expect(span.attributes).not.toHaveProperty(['db.postgresql.plan']);
      const paramKeys = Object.keys(span.attributes).filter((k) =>
        k.startsWith('db.query.parameter.'),
      );
      expect(paramKeys).toEqual([]);
    }

    const otlpJson = serializeToOtlpJson(exported);
    expect(otlpJson).not.toContain('alice@example.com');
  });

  it('[53.2] keeps database span name, timing, and non-statement attributes when SQL capture is off', async () => {
    const { mem, provider, rawSpans } = setupWrappedPipeline();

    await runWithPgInstrumentation(provider, async (createClient) => {
      const client = createClient();
      await client.query(
        "SELECT id FROM users WHERE email = 'alice@example.com'",
      );
    });

    const exported = mem.getFinishedSpans();
    expect(exported).toHaveLength(1);
    expect(rawSpans).toHaveLength(1);

    const span = exported[0];
    const orig = rawSpans[0];
    expect(span.name).toBe('pg.query:SELECT appdb');
    // instrumentation-pg 0.76 emits only the stable database semconv names.
    expect(span.attributes['db.system.name']).toBe('postgresql');
    expect(span.attributes['db.namespace']).toBe('appdb');
    expect(isHrTimeOnOrAfter(span.endTime, span.startTime)).toBe(true);
    expect(isHrTimeNonNegative(span.duration)).toBe(true);
    expect(span.startTime).toEqual(orig.startTime);
    expect(span.endTime).toEqual(orig.endTime);
    expect(span.duration).toEqual(orig.duration);
    expect(span.resource).toBe(orig.resource);
    expect(span.instrumentationScope).toEqual(orig.instrumentationScope);
    expect(span.spanContext()).toEqual(orig.spanContext());
  });

  it('[53.3] strips database error text from DB spans, attribute-limited DB spans, and propagated NestJS DB errors when SQL capture is off', async () => {
    const mem = new InMemorySpanExporter();
    const wrapped = wrapTraceExporter(mem);

    // 1. Failing pg Client query
    const provider1 = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(wrapped)],
    });
    await runWithPgInstrumentation(provider1, async (createClient) => {
      const client = createClient(
        new Error(
          'duplicate key value violates unique constraint: Key (email)=(alice@example.com) already exists',
        ),
      );
      await expect(
        client.query('INSERT INTO users (email) VALUES ($1)', [
          'alice@example.com',
        ]),
      ).rejects.toThrow();
    });

    // 2. Failing pg span under OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT=0
    process.env.OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT = '0';
    const provider2 = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(wrapped)],
    });
    await runWithPgInstrumentation(provider2, async (createClient) => {
      const client = createClient(
        new Error('Key (email)=(alice@example.com) already exists'),
      );
      await expect(
        client.query('INSERT INTO users (email) VALUES ($1)', [
          'alice@example.com',
        ]),
      ).rejects.toThrow();
    });
    delete process.env.OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT;

    // 3. Database span with db.system.name + error status + exception event
    // 4. NestJS handler span with QueryFailedError
    const provider3 = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(wrapped)],
    });
    const dbTracer = provider3.getTracer('synthetic-db');
    const dbErr = new Error('Key (email)=(alice@example.com) already exists');
    const dbSpan = dbTracer.startSpan('db.insert', {
      attributes: { 'db.system.name': 'postgresql' },
    });
    dbSpan.setStatus({
      code: SpanStatusCode.ERROR,
      message: 'Key (email)=(alice@example.com) already exists',
    });
    dbSpan.recordException(dbErr);
    dbSpan.end();

    const nestTracer = provider3.getTracer(
      '@opentelemetry/instrumentation-nestjs-core',
    );
    const qfe = new QueryFailedError(
      'INSERT INTO users ...',
      ['alice@example.com'],
      new Error('Key (email)=(alice@example.com) already exists'),
    );
    const nestSpan = nestTracer.startSpan('UsersController.create', {
      attributes: { component: '@nestjs/core' },
    });
    nestSpan.setStatus({ code: SpanStatusCode.ERROR, message: qfe.message });
    nestSpan.recordException(qfe);
    nestSpan.end();

    await provider3.forceFlush();

    const exported = mem.getFinishedSpans();
    expect(exported).toHaveLength(4);
    expect(exported[1].attributes).toEqual({});
    expect(exported[1].instrumentationScope.name).toBe(
      '@opentelemetry/instrumentation-pg',
    );
    expect(exported[2].events.some((e) => e.name === 'exception')).toBe(true);
    expect(exported[3].attributes['component']).toBe('@nestjs/core');
    expect(exported[3].events.some((e) => e.name === 'exception')).toBe(true);

    for (const span of exported) {
      expect(span.status.code).toBe(SpanStatusCode.ERROR);
      expect(span.status.message).toBeUndefined();
      // instrumentation-pg 0.76 records only a generic exception.message on
      // its own spans, with no exception.type, so only the other spans keep one.
      const pgSpan =
        span.instrumentationScope.name === '@opentelemetry/instrumentation-pg';
      for (const ev of span.events) {
        if (ev.name === 'exception') {
          if (!pgSpan) expect(ev.attributes?.['exception.type']).toBeDefined();
          expect(ev.attributes).not.toHaveProperty(['exception.message']);
          expect(ev.attributes).not.toHaveProperty(['exception.stacktrace']);
        }
      }
    }

    const otlpJson = serializeToOtlpJson(exported);
    expect(otlpJson).not.toContain('alice@example.com');

    await provider1.shutdown();
    await provider2.shutdown();
    await provider3.shutdown();
  });

  it('[53.4] preserves SQL statement attributes and DB error details when APSO_TRACE_SQL is true', async () => {
    process.env.APSO_TRACE_SQL = 'true';
    expect(isSqlCaptureEnabled()).toBe(true);
    const { mem, provider } = setupWrappedPipeline();

    await runWithPgInstrumentation(provider, async (createClient) => {
      const client = createClient();
      await client.query(
        "SELECT * FROM users WHERE email = 'alice@example.com'",
      );

      const tracer = provider.getTracer('synthetic-db');
      const span = tracer.startSpan('db.query', {
        attributes: {
          'db.system.name': 'postgresql',
          'db.query.text': 'SELECT 1',
        },
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'db error' });
      span.recordException(new Error('db error'));
      span.end();
    });

    const exported = mem.getFinishedSpans();
    expect(exported).toHaveLength(2);
    const pgSpan = exported[0];
    const synthSpan = exported[1];
    expect(String(pgSpan.attributes['db.query.text'])).toContain(
      'alice@example.com',
    );
    expect(synthSpan.attributes['db.query.text']).toBe('SELECT 1');
    expect(synthSpan.status.message).toBe('db error');
    expect(synthSpan.events[0].attributes?.['exception.message']).toBe(
      'db error',
    );
  });

  it.each(['false', '0', 'no', '', 'on', 'random'])(
    '[53.5] keeps SQL statement capture off when APSO_TRACE_SQL is %j',
    async (val) => {
      process.env.APSO_TRACE_SQL = val;
      expect(isSqlCaptureEnabled()).toBe(false);
      const { mem, provider } = setupWrappedPipeline();

      await runWithPgInstrumentation(provider, async (createClient) => {
        const client = createClient();
        await client.query(
          "SELECT * FROM users WHERE email = 'alice@example.com'",
        );

        const tracer = provider.getTracer('synthetic-db');
        const span = tracer.startSpan('db.query', {
          attributes: {
            'db.system.name': 'postgresql',
            'db.query.text': 'SELECT 1',
          },
        });
        span.end();
      });

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);
      for (const span of exported) {
        expect(span.attributes).not.toHaveProperty(['db.statement']);
        expect(span.attributes).not.toHaveProperty(['db.query.text']);
      }
    },
  );

  it.each(['true', 'TRUE', ' Yes ', 'yes', '1'])(
    '[53.6] enables SQL statement capture when APSO_TRACE_SQL is %j',
    async (val) => {
      process.env.APSO_TRACE_SQL = val;
      expect(isSqlCaptureEnabled()).toBe(true);
      const { mem, provider } = setupWrappedPipeline();

      await runWithPgInstrumentation(provider, async (createClient) => {
        const client = createClient();
        await client.query(
          "SELECT * FROM users WHERE email = 'alice@example.com'",
        );
      });

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(String(exported[0].attributes['db.query.text'])).toContain(
        'alice@example.com',
      );
    },
  );

  it('[53.7] leaves non-database spans and their non-DB error messages unchanged when SQL capture is off', async () => {
    const { mem, provider } = setupWrappedPipeline();
    const tracer = provider.getTracer('http-test');
    const span = tracer.startSpan('GET /api/users', {
      attributes: { 'http.route': '/api/users' },
    });
    const err = new Error('boom');
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'boom' });
    span.recordException(err);
    span.end();

    await provider.forceFlush();

    const exported = mem.getFinishedSpans();
    expect(exported).toHaveLength(1);
    expect(exported[0].attributes['http.route']).toBe('/api/users');
    expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
    expect(exported[0].status.message).toBe('boom');
    expect(exported[0].events[0].attributes?.['exception.message']).toBe(
      'boom',
    );
    await provider.shutdown();
  });

  it('[53.8] forwards export results, forceFlush, and shutdown without mutating original spans', async () => {
    const provider = new BasicTracerProvider();
    const tracer = provider.getTracer('batch-test');

    const dbSpan = tracer.startSpan('db.query', {
      attributes: {
        'db.system.name': 'postgresql',
        'db.query.text': 'SELECT 1',
      },
    });
    dbSpan.setStatus({ code: SpanStatusCode.ERROR, message: 'db err' });
    dbSpan.end();

    const httpSpan = tracer.startSpan('GET /health', {
      attributes: { 'http.route': '/health' },
    });
    httpSpan.end();

    let receivedSpans: ReadableSpan[] = [];
    const innerExporter: SpanExporter = {
      export(spans, cb) {
        receivedSpans = spans;
        cb({
          code: ExportResultCode.FAILED,
          error: new Error('collector down'),
        });
      },
      forceFlush: jest.fn().mockRejectedValue(new Error('flush failed')),
      shutdown: jest.fn().mockRejectedValue(new Error('collector down')),
    };

    const wrapped = wrapTraceExporter(innerExporter);
    const callbackResult = await new Promise<core.ExportResult>((resolve) => {
      wrapped.export(
        [
          dbSpan as unknown as ReadableSpan,
          httpSpan as unknown as ReadableSpan,
        ],
        resolve,
      );
    });

    expect(receivedSpans).toHaveLength(2);
    expect(receivedSpans[0].attributes).not.toHaveProperty(['db.query.text']);
    expect(receivedSpans[0].status.message).toBeUndefined();
    expect(receivedSpans[1].attributes['http.route']).toBe('/health');

    expect(
      (dbSpan as unknown as ReadableSpan).attributes['db.query.text'],
    ).toBe('SELECT 1');
    expect((dbSpan as unknown as ReadableSpan).status.message).toBe('db err');

    expect(callbackResult.code).toBe(ExportResultCode.FAILED);
    expect(callbackResult.error?.message).toBe('collector down');

    await expect(wrapped.forceFlush?.()).rejects.toThrow('flush failed');
    await expect(wrapped.shutdown()).rejects.toThrow('collector down');
    await provider.shutdown();
  });

  it('[53.9] sanitizes unsafe database span names containing inline SQL literals or newlines when SQL capture is off', async () => {
    const { mem, provider } = setupWrappedPipeline();

    await runWithPgInstrumentation(provider, async (createClient) => {
      const client = createClient();
      await client.query("SELECT('alice@example.com')");
      await client.query(
        "SELECT\n* FROM users WHERE email = 'alice@example.com'",
      );
    });

    const exported = mem.getFinishedSpans();
    expect(exported).toHaveLength(2);
    for (const span of exported) {
      expect(span.name.toLowerCase()).not.toContain('alice@example.com');
      expect(span.name).toBe('pg.query:SELECT appdb');
    }
  });

  it('[53.10] wires wrapTraceExporter and enhancedDatabaseReporting false in startTracing when tracing is enabled', () => {
    process.env.OTEL_ENABLED = 'true';
    delete process.env.APSO_TELEMETRY;

    const mockSdkStart = jest.fn();
    const mockSdkShutdown = jest.fn().mockResolvedValue(undefined);
    const sdkCtor = jest.fn().mockImplementation(() => ({
      start: mockSdkStart,
      shutdown: mockSdkShutdown,
    }));
    const mockOtlpInstance = {
      export: jest.fn((_spans, cb) => cb({ code: ExportResultCode.SUCCESS })),
      shutdown: jest.fn().mockResolvedValue(undefined),
      forceFlush: jest.fn().mockResolvedValue(undefined),
    };
    const otlpCtor = jest.fn().mockImplementation(() => mockOtlpInstance);

    const autoInstCalls: Array<Record<string, unknown>> = [];

    jest.isolateModules(() => {
      jest.doMock('@opentelemetry/sdk-node', () => ({
        NodeSDK: sdkCtor,
      }));
      jest.doMock('@opentelemetry/exporter-trace-otlp-http', () => ({
        OTLPTraceExporter: otlpCtor,
      }));
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const autoInst = require('@opentelemetry/auto-instrumentations-node');
      const origGetAuto = autoInst.getNodeAutoInstrumentations;
      jest
        .spyOn(autoInst, 'getNodeAutoInstrumentations')
        .mockImplementation((cfg: unknown) => {
          autoInstCalls.push(cfg as Record<string, unknown>);
          return origGetAuto(cfg);
        });

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const tracingMod = require('./tracing');
      tracingMod.startTracing();
    });

    expect(otlpCtor).toHaveBeenCalledTimes(1);
    expect(sdkCtor).toHaveBeenCalledTimes(1);
    expect(mockSdkStart).toHaveBeenCalledTimes(1);

    const sdkConfig = sdkCtor.mock.calls[0][0];
    expect(sdkConfig.traceExporter).toBeDefined();
    expect(sdkConfig.traceExporter).not.toBe(mockOtlpInstance);

    // Verify the traceExporter passed to NodeSDK actually redacts DB spans before forwarding to OTLPTraceExporter
    const provider = new BasicTracerProvider();
    const dbSpan = provider.getTracer('test').startSpan('db.query', {
      attributes: {
        'db.system': 'postgresql',
        'db.statement': "SELECT * FROM users WHERE email = 'alice@example.com'",
      },
    });
    dbSpan.end();
    sdkConfig.traceExporter.export([dbSpan], jest.fn());
    expect(mockOtlpInstance.export).toHaveBeenCalledTimes(1);
    const forwardedSpan = mockOtlpInstance.export.mock.calls[0][0][0];
    expect(forwardedSpan.attributes).not.toHaveProperty(['db.statement']);

    expect(autoInstCalls).toHaveLength(1);
    expect(autoInstCalls[0]['@opentelemetry/instrumentation-pg']).toEqual({
      enhancedDatabaseReporting: false,
    });
  });

  describe('additional redaction edge cases', () => {
    it('strips NestJS QueryFailedError details even when driverError carries SQLSTATE code', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const driverErr = Object.assign(
        new Error('Key (email)=(alice@example.com) already exists'),
        { code: '23505' },
      );
      const qfe = new QueryFailedError(
        'INSERT INTO users ...',
        ['alice@example.com'],
        driverErr,
      );
      const tracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );
      const span = tracer.startSpan('UsersController.create', {
        attributes: { component: '@nestjs/core' },
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: qfe.message });
      span.recordException(qfe);
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes?.['exception.type']).toBe(
        '23505',
      );
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');

      await provider.shutdown();
    });

    it('detects instrumentationScope DB spans with no attributes and normalizes non-verb pg span names', () => {
      const received: ReadableSpan[] = [];
      const inner: SpanExporter = {
        export(spans, cb) {
          received.push(...spans);
          cb({ code: ExportResultCode.SUCCESS });
        },
        shutdown: () => Promise.resolve(),
      };
      const wrapped = wrapTraceExporter(inner, false);
      expect(wrapped.forceFlush).toBeUndefined();

      const spanWithScope = {
        name: "pg.query:('alice@example.com') appdb",
        kind: api.SpanKind.CLIENT,
        spanContext: () => ({ traceId: '1', spanId: '2', traceFlags: 1 }),
        startTime: [1, 0],
        endTime: [1, 10],
        duration: [0, 10],
        ended: true,
        status: { code: SpanStatusCode.ERROR, message: 'secret error' },
        attributes: {},
        links: [],
        events: [],
        resource: {} as ReadableSpan['resource'],
        instrumentationScope: { name: '@opentelemetry/instrumentation-pg' },
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
      } as unknown as ReadableSpan;

      wrapped.export([spanWithScope], jest.fn());
      expect(received).toHaveLength(1);
      expect(received[0].name).toBe('pg.query:QUERY');
      expect(received[0].status.message).toBeUndefined();
    });

    it('strips propagated TypeORM EntityNotFoundError and EntityPropertyNotFoundError details on NestJS spans', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const tracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      const enf = new EntityNotFoundError('User', {
        where: { email: 'alice@example.com' },
      });
      const s1 = tracer.startSpan('UsersController.findOne', {
        attributes: { component: '@nestjs/core' },
      });
      s1.setStatus({ code: SpanStatusCode.ERROR, message: enf.message });
      s1.recordException(enf);
      s1.end();

      const epnf = new EntityPropertyNotFoundError('alice@example.com', {
        name: 'User',
      } as never);
      const s2 = tracer.startSpan('UsersController.search', {
        attributes: { component: '@nestjs/core' },
      });
      s2.setStatus({ code: SpanStatusCode.ERROR, message: epnf.message });
      s2.recordException(epnf);
      s2.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes?.['exception.type']).toBe(
        'EntityNotFoundError',
      );
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      expect(exported[1].status.message).toBeUndefined();
      expect(exported[1].events[0].attributes?.['exception.type']).toBe(
        'EntityPropertyNotFoundError',
      );
      expect(exported[1].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[1].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('redacts every TypeORMError subclass exported by typeorm', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const tracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      const typeormErrorClasses = Object.entries(typeorm).filter(
        ([key, val]) =>
          key.endsWith('Error') &&
          typeof val === 'function' &&
          (val === TypeORMError || val.prototype instanceof TypeORMError),
      );
      expect(typeormErrorClasses.length).toBeGreaterThanOrEqual(60);

      for (const [name] of typeormErrorClasses) {
        const span = tracer.startSpan(`Handler.${name}`, {
          attributes: { component: '@nestjs/core' },
        });
        const err = new Error('secret alice@example.com');
        err.name = name;
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        span.recordException(err);
        span.end();
      }

      await provider.forceFlush();
      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(typeormErrorClasses.length);
      for (const span of exported) {
        expect(span.status.message).toBeUndefined();
        expect(span.events[0].attributes).not.toHaveProperty([
          'exception.message',
        ]);
        expect(span.events[0].attributes).not.toHaveProperty([
          'exception.stacktrace',
        ]);
      }
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('strips propagated native pg DatabaseError with SQLSTATE code or lowercase error name', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const tracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      const pgErrWithCode = new PgDatabaseError(
        'invalid input syntax for type uuid: "alice@example.com"',
        42,
        'error',
      );
      pgErrWithCode.code = '22P02';
      const s1 = tracer.startSpan('UsersController.getById', {
        attributes: { component: '@nestjs/core' },
      });
      s1.setStatus({
        code: SpanStatusCode.ERROR,
        message: pgErrWithCode.message,
      });
      s1.recordException(pgErrWithCode);
      s1.end();

      const pgErrNoCode = new PgDatabaseError(
        'received invalid response for alice@example.com',
        12,
        'error',
      );
      const s2 = tracer.startSpan('UsersController.raw', {
        attributes: { component: '@nestjs/core' },
      });
      s2.setStatus({
        code: SpanStatusCode.ERROR,
        message: pgErrNoCode.message,
      });
      s2.recordException(pgErrNoCode);
      s2.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes?.['exception.type']).toBe(
        '22P02',
      );
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      expect(exported[1].status.message).toBeUndefined();
      expect(exported[1].events[0].attributes?.['exception.type']).toBe(
        'error',
      );
      expect(exported[1].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[1].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('strips numeric SQL literals from pg span names and strips unsafe db.postgresql.plan', async () => {
      const { mem, provider } = setupWrappedPipeline();

      await runWithPgInstrumentation(provider, async (createClient) => {
        const client = createClient();
        await client.query('SELECT-314159265::bigint');
        await client.query({
          name: "SELECT('alice@example.com')",
          text: "SELECT('alice@example.com')",
        });
      });

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);

      expect(exported[0].name).toBe('pg.query:SELECT appdb');
      expect(exported[0].attributes).not.toHaveProperty(['db.statement']);

      expect(exported[1].name).toBe('pg.query:QUERY appdb');
      expect(exported[1].attributes).not.toHaveProperty(['db.statement']);
      expect(exported[1].attributes).not.toHaveProperty(['db.postgresql.plan']);

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('314159265');
      expect(otlpJson).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('strips propagated DB error status when OTEL_SPAN_EVENT_COUNT_LIMIT=0 drops exception events', async () => {
      process.env.OTEL_SPAN_EVENT_COUNT_LIMIT = '0';
      const { mem, provider } = setupWrappedPipeline();
      const tracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      const qfe = new QueryFailedError(
        'INSERT INTO users ...',
        ['alice@example.com'],
        new Error('custom failure for alice@example.com'),
      );
      const span = tracer.startSpan('UsersController.create', {
        attributes: { component: '@nestjs/core' },
      });
      span.recordException(qfe);
      span.setStatus({ code: SpanStatusCode.ERROR, message: qfe.message });
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].events).toEqual([]);
      expect(exported[0].droppedEventsCount).toBe(1);
      expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(exported[0].status.message).toBeUndefined();
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');

      await provider.shutdown();
    });

    it('preserves unrelated non-DB errors whose messages mention DatabaseError or carry Node errno codes', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const tracer = provider.getTracer('http-test');

      const mentionErr = new Error('Unknown option DatabaseError');
      const s1 = tracer.startSpan('GET /api/config', {
        attributes: {
          'http.route': '/api/config',
          'http.error_name': 'Error',
          'http.error_message': mentionErr.message,
        },
      });
      s1.setStatus({ code: SpanStatusCode.ERROR, message: mentionErr.message });
      s1.recordException(mentionErr);
      s1.end();

      const errnoErr = Object.assign(new Error('socket closed'), {
        code: 'EPIPE',
      });
      const s2 = tracer.startSpan('GET /api/stream', {
        attributes: { 'http.route': '/api/stream' },
      });
      s2.setStatus({ code: SpanStatusCode.ERROR, message: errnoErr.message });
      s2.recordException(errnoErr);
      s2.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);

      expect(exported[0].status.message).toBe('Unknown option DatabaseError');
      expect(exported[0].attributes['http.error_message']).toBe(
        'Unknown option DatabaseError',
      );
      expect(exported[0].events[0].attributes?.['exception.message']).toBe(
        'Unknown option DatabaseError',
      );
      expect(
        exported[0].events[0].attributes?.['exception.stacktrace'],
      ).toBeDefined();

      expect(exported[1].status.message).toBe('socket closed');
      expect(exported[1].events[0].attributes?.['exception.type']).toBe(
        'EPIPE',
      );
      expect(exported[1].events[0].attributes?.['exception.message']).toBe(
        'socket closed',
      );

      await provider.shutdown();
    });

    it('strips http.error_message on HTTP spans recording a propagated DB error', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const tracer = provider.getTracer('@opentelemetry/instrumentation-http');

      const qfe = new QueryFailedError(
        'INSERT INTO users ...',
        ['alice@example.com'],
        new Error('Key (email)=(alice@example.com) already exists'),
      );
      const span = tracer.startSpan('POST /api/users', {
        attributes: {
          'http.route': '/api/users',
          'http.error_name': qfe.name,
          'http.error_message': qfe.message,
        },
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: qfe.message });
      span.recordException(qfe);
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].attributes).not.toHaveProperty(['http.error_message']);
      expect(exported[0].attributes['http.error_name']).toBe(
        'QueryFailedError',
      );
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');

      await provider.shutdown();
    });

    it('never records db.postgresql.values on parameterized pg queries even when APSO_TRACE_SQL is true', async () => {
      process.env.APSO_TRACE_SQL = 'true';
      const { mem, provider } = setupWrappedPipeline();

      await runWithPgInstrumentation(provider, async (createClient) => {
        const client = createClient();
        await client.query('SELECT * FROM users WHERE email = $1', [
          'alice@example.com',
        ]);
      });

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].attributes['db.query.text']).toBe(
        'SELECT * FROM users WHERE email = $1',
      );
      expect(exported[0].attributes).not.toHaveProperty([
        'db.postgresql.values',
      ]);
      await provider.shutdown();
    });

    it('strips customer data from pg prepared statement names with or without db.name', async () => {
      const { mem, provider } = setupWrappedPipeline();

      await runWithPgInstrumentation(provider, async (createClient) => {
        const client = createClient();
        await client.query({
          name: 'Alice_Smith',
          text: 'SELECT 1',
        });
        await client.query({
          name: 'alice@example.com',
          text: 'SELECT 1',
        });
        await client.query({
          name: 'select_alice_smith',
          text: 'SELECT 1',
        });

        const noDbClient = createClient();
        noDbClient.connectionParameters.database = undefined;
        await noDbClient.query({
          name: 'lookup secretvalue',
          text: 'SELECT 1',
        });
        await noDbClient.query({
          name: 'SELECT secretvalue',
          text: 'SELECT 1',
        });
      });

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(5);
      expect(exported[0].name).toBe('pg.query:QUERY appdb');
      expect(exported[1].name).toBe('pg.query:QUERY appdb');
      expect(exported[2].name).toBe('pg.query:QUERY appdb');
      expect(exported[3].name).toBe('pg.query:QUERY');
      expect(exported[4].name).toBe('pg.query:QUERY');

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson.toLowerCase()).not.toContain('alice');
      expect(otlpJson.toLowerCase()).not.toContain('secretvalue');
      await provider.shutdown();
    });

    it('does not leak prepared statement words when OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT=0 drops db.name and db.postgresql.plan', async () => {
      process.env.OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT = '0';
      const { mem, provider } = setupWrappedPipeline();

      await runWithPgInstrumentation(provider, async (createClient) => {
        const noDbClient = createClient();
        noDbClient.connectionParameters.database = undefined;
        await noDbClient.query({
          name: 'lookup secretvalue',
          text: 'SELECT 1',
        });
        await noDbClient.query({
          name: 'SELECT secretvalue',
          text: 'SELECT 1',
        });
        await noDbClient.query({
          name: 'Alice_Smith',
          text: 'SELECT 1',
        });
        await noDbClient.query({
          name: 'select_alice_smith',
          text: 'SELECT 1',
        });
        await noDbClient.query('SELECT 1');
      });

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(5);
      expect(exported[0].name).toBe('pg.query:QUERY');
      expect(exported[1].name).toBe('pg.query:SELECT');
      expect(exported[2].name).toBe('pg.query:QUERY');
      expect(exported[3].name).toBe('pg.query:QUERY');
      expect(exported[4].name).toBe('pg.query:SELECT');

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson.toLowerCase()).not.toContain('secretvalue');
      expect(otlpJson.toLowerCase()).not.toContain('alice');
      await provider.shutdown();
    });

    it('sanitizes SQL literals from MySQL and MySQL2 span names', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const mysql2Tracer = provider.getTracer(
        '@opentelemetry/instrumentation-mysql2',
      );
      const mysqlTracer = provider.getTracer(
        '@opentelemetry/instrumentation-mysql',
      );

      const s1 = mysql2Tracer.startSpan("SELECT('alice@example.com')", {
        attributes: {
          'db.system': 'mysql',
          'db.statement': "SELECT('alice@example.com')",
        },
      });
      s1.end();

      const s2 = mysql2Tracer.startSpan(
        "SELECT\n* FROM users WHERE email = 'alice@example.com'",
        {
          attributes: {
            'db.system': 'mysql',
            'db.statement':
              "SELECT\n* FROM users WHERE email = 'alice@example.com'",
          },
        },
      );
      s2.end();

      const s3 = mysqlTracer.startSpan('SELECT-314159265', {
        attributes: { 'db.system': 'mysql' },
      });
      s3.end();

      const s4 = mysql2Tracer.startSpan("/*alice@example.com*/SELECT", {
        attributes: { 'db.system': 'mysql' },
      });
      s4.end();

      const s5 = mysql2Tracer.startSpan('SELECT', {
        attributes: {
          'db.system': 'mysql',
          'db.statement': "SELECT * FROM users WHERE email = 'alice@example.com'",
        },
      });
      s5.end();

      // Also verify attribute-limited MySQL2 spans (detected by instrumentation scope)
      const s6 = mysql2Tracer.startSpan("SELECT('alice@example.com')");
      s6.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(6);
      expect(exported[0].name).toBe('SELECT');
      expect(exported[1].name).toBe('SELECT');
      expect(exported[2].name).toBe('SELECT');
      expect(exported[3].name).toBe('QUERY');
      expect(exported[4].name).toBe('SELECT');
      expect(exported[5].name).toBe('SELECT');

      for (const span of exported) {
        expect(span.attributes).not.toHaveProperty(['db.statement']);
      }
      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).not.toContain('314159265');
      await provider.shutdown();
    });

    it('preserves diagnostic details on non-DB error spans when an earlier non-exception event is dropped', async () => {
      process.env.OTEL_SPAN_EVENT_COUNT_LIMIT = '1';
      const { mem, provider } = setupWrappedPipeline();
      const tracer = provider.getTracer('@opentelemetry/instrumentation-http');

      const span = tracer.startSpan('POST /api/users', {
        attributes: { 'http.route': '/api/users' },
      });
      span.addEvent('request-start');
      const err = new Error('boom');
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'boom' });
      span.recordException(err);
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].droppedEventsCount).toBe(1);
      expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(exported[0].status.message).toBe('boom');
      expect(exported[0].events).toHaveLength(1);
      expect(exported[0].events[0].name).toBe('exception');
      expect(exported[0].events[0].attributes?.['exception.message']).toBe(
        'boom',
      );
      expect(
        exported[0].events[0].attributes?.['exception.stacktrace'],
      ).toBeDefined();
      await provider.shutdown();
    });

    it('does not misclassify ordinary application validation errors as DB errors', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const tracer = provider.getTracer('@opentelemetry/instrumentation-http');

      const validationErr = new Error('invalid input syntax for date');
      const s1 = tracer.startSpan('POST /api/events', {
        attributes: {
          'http.route': '/api/events',
          'http.error_name': 'Error',
          'http.error_message': validationErr.message,
        },
      });
      s1.setStatus({
        code: SpanStatusCode.ERROR,
        message: validationErr.message,
      });
      s1.recordException(validationErr);
      s1.end();

      // Also verify status-only span without an exception event
      const s2 = tracer.startSpan('POST /api/events', {
        attributes: { 'http.route': '/api/events' },
      });
      s2.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'invalid input syntax for date',
      });
      s2.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);
      expect(exported[0].status.message).toBe('invalid input syntax for date');
      expect(exported[0].attributes['http.error_message']).toBe(
        'invalid input syntax for date',
      );
      expect(exported[0].events[0].attributes?.['exception.message']).toBe(
        'invalid input syntax for date',
      );
      expect(
        exported[0].events[0].attributes?.['exception.stacktrace'],
      ).toBeDefined();
      expect(exported[1].status.message).toBe('invalid input syntax for date');
      await provider.shutdown();
    });

    it('strips propagated pg prepared-statement conflict errors and SQL attributes attached to span events', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );
      const conflictErr = new Error(
        "Prepared statements must be unique - 'lookup-alice@example.com' was used for a different statement",
      );
      const nestSpan = nestTracer.startSpan('UsersController.lookup', {
        attributes: { component: '@nestjs/core' },
      });
      nestSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: conflictErr.message,
      });
      nestSpan.recordException(conflictErr);
      nestSpan.end();

      const dbTracer = provider.getTracer('synthetic-db');
      const dbSpan = dbTracer.startSpan('db.query', {
        attributes: { 'db.system.name': 'postgresql' },
      });
      dbSpan.addEvent('query', {
        'db.statement': "SELECT 'alice@example.com'",
        'db.query.parameter.0': 'alice@example.com',
        stage: 'execute',
      });
      dbSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);
      expect(exported[1].events[0].attributes).toEqual({ stage: 'execute' });
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('strips propagated DB errors recorded via grpc.error_name and grpc.error_message without an exception event', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const grpcTracer = provider.getTracer(
        '@opentelemetry/instrumentation-grpc',
      );

      const qfe = new QueryFailedError(
        'INSERT INTO users ...',
        ['alice@example.com'],
        new Error('Key (email)=(alice@example.com) already exists'),
      );
      const span = grpcTracer.startSpan('grpc.users.UsersService/Create', {
        attributes: {
          'rpc.system': 'grpc',
          'grpc.error_name': qfe.name,
          'grpc.error_message': qfe.message,
        },
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: qfe.message });
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].attributes).not.toHaveProperty(['grpc.error_message']);
      expect(exported[0].attributes['grpc.error_name']).toBe(
        'QueryFailedError',
      );
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('strips exception.message and exception.stacktrace stored directly in span attributes on DB spans', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const dbTracer = provider.getTracer('synthetic-db');
      const httpTracer = provider.getTracer('http-test');

      const dbSpan = dbTracer.startSpan('db.query', {
        attributes: {
          'db.system': 'postgresql',
          'exception.type': 'QueryFailedError',
          'exception.message': 'Key (email)=(alice@example.com) already exists',
          'exception.stacktrace':
            'QueryFailedError: Key (email)=(alice@example.com) already exists\n    at QueryRunner.query',
        },
      });
      dbSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'Key (email)=(alice@example.com) already exists',
      });
      dbSpan.end();

      const httpSpan = httpTracer.startSpan('GET /api/health', {
        attributes: {
          'http.route': '/api/health',
          'exception.type': 'Error',
          'exception.message': 'upstream timeout',
          'exception.stacktrace': 'Error: upstream timeout\n    at handler',
        },
      });
      httpSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'upstream timeout',
      });
      httpSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);
      expect(exported[0].attributes['exception.type']).toBe('QueryFailedError');
      expect(exported[0].attributes).not.toHaveProperty(['exception.message']);
      expect(exported[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);
      expect(exported[0].status.message).toBeUndefined();

      expect(exported[1].attributes['exception.message']).toBe(
        'upstream timeout',
      );
      expect(exported[1].attributes['exception.stacktrace']).toBe(
        'Error: upstream timeout\n    at handler',
      );
      expect(exported[1].status.message).toBe('upstream timeout');
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('redacts DB error status even when a subsequent unrelated exception evicts the DB exception event', async () => {
      process.env.OTEL_SPAN_EVENT_COUNT_LIMIT = '1';
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      const qfe = new QueryFailedError(
        'INSERT INTO users ...',
        ['alice@example.com'],
        new Error('custom db failure for alice@example.com'),
      );
      const span = nestTracer.startSpan('UsersController.create', {
        attributes: { component: '@nestjs/core' },
      });
      span.recordException(qfe);
      span.setStatus({ code: SpanStatusCode.ERROR, message: qfe.message });
      span.recordException(new Error('cleanup failed'));
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].droppedEventsCount).toBe(1);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events).toHaveLength(1);
      expect(exported[0].events[0].attributes?.['exception.message']).toBe(
        'cleanup failed',
      );
      expect(
        exported[0].events[0].attributes?.['exception.stacktrace'],
      ).toBeDefined();
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('preserves status message on non-DB HTTP spans whose routine non-exception events were dropped', async () => {
      process.env.OTEL_SPAN_EVENT_COUNT_LIMIT = '1';
      const { mem, provider } = setupWrappedPipeline();
      const httpTracer = provider.getTracer(
        '@opentelemetry/instrumentation-http',
      );

      const span = httpTracer.startSpan('GET /api/orders', {
        attributes: { 'http.route': '/api/orders' },
      });
      span.addEvent('request');
      span.addEvent('response');
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'request timed out',
      });
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].droppedEventsCount).toBe(1);
      expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(exported[0].status.message).toBe('request timed out');
      await provider.shutdown();
    });

    it('strips db.mysql.values from MySQL spans', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const mysqlTracer = provider.getTracer(
        '@opentelemetry/instrumentation-mysql',
      );

      const span = mysqlTracer.startSpan('SELECT', {
        attributes: {
          'db.system': 'mysql',
          'db.statement': 'SELECT * FROM users WHERE email = ?',
          'db.mysql.values': ['alice@example.com'],
        },
      });
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].attributes).not.toHaveProperty(['db.statement']);
      expect(exported[0].attributes).not.toHaveProperty(['db.mysql.values']);
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('preserves valid PostgreSQL SQL commands like REASSIGN in pg span names', async () => {
      const { mem, provider } = setupWrappedPipeline();

      await runWithPgInstrumentation(provider, async (createClient) => {
        const client = createClient();
        await client.query('REASSIGN OWNED BY old_user TO new_user');
      });

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].name).toBe('pg.query:REASSIGN appdb');
      expect(exported[0].attributes).not.toHaveProperty(['db.statement']);
      await provider.shutdown();
    });

    it('strips @apso/crud-typeorm BadRequestException messages wrapping PostgreSQL filter errors', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      const wrappedErr = new Error(
        'Invalid filter value or operator for the column type: invalid input syntax for type integer: "alice@example.com"',
      );
      wrappedErr.name = 'BadRequestException';
      const span = nestTracer.startSpan('UsersController.getManyBase', {
        attributes: { component: '@nestjs/core' },
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: wrappedErr.message });
      span.recordException(wrappedErr);
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes?.['exception.type']).toBe(
        'BadRequestException',
      );
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('preserves diagnostics on unrelated HTTP spans when error.type is lowercase error', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const httpTracer = provider.getTracer(
        '@opentelemetry/instrumentation-http',
      );

      const err = new Error('upstream timeout');
      const span = httpTracer.startSpan('GET /api/orders', {
        attributes: {
          'http.route': '/api/orders',
          'error.type': 'error',
        },
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      span.recordException(err);
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].status.message).toBe('upstream timeout');
      expect(exported[0].events[0].attributes?.['exception.message']).toBe(
        'upstream timeout',
      );
      expect(
        exported[0].events[0].attributes?.['exception.stacktrace'],
      ).toBeDefined();
      await provider.shutdown();
    });

    it('sanitizes dotted numeric SQL literals like SELECT.1234 on non-pg-prefixed DB spans', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const dbTracer = provider.getTracer('synthetic-db');

      const span = dbTracer.startSpan('SELECT.1234', {
        attributes: {
          'db.system': 'postgresql',
          'db.query.text': 'SELECT.1234',
        },
      });
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].name).toBe('SELECT');
      expect(exported[0].attributes).not.toHaveProperty(['db.query.text']);
      expect(serializeToOtlpJson(exported)).not.toContain('1234');
      await provider.shutdown();
    });

    it('preserves leading SQL verb when followed by unary SQL operators like ~ or |/', async () => {
      const { mem, provider } = setupWrappedPipeline();

      await runWithPgInstrumentation(provider, async (createClient) => {
        const client = createClient();
        await client.query('SELECT~42');
        await client.query('SELECT|/25');
      });

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);
      expect(exported[0].name).toBe('pg.query:SELECT appdb');
      expect(exported[1].name).toBe('pg.query:SELECT appdb');
      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('~42');
      expect(otlpJson).not.toContain('|/25');
      await provider.shutdown();
    });

    it('strips @apso/crud-typeorm BadRequestException wrapping Postgres 42703 errors while preserving non-DB crud-typeorm errors', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      class UsersService extends TypeOrmCrudService<Record<string, unknown>> {
        public runQuery<T>(fn: () => Promise<T>): Promise<T> {
          return (
            this as unknown as {
              run: <R>(query: () => Promise<R>, isPostgrest: boolean) => Promise<R>;
            }
          ).run(fn, true);
        }
      }
      const svc = new UsersService({} as never);

      // 1. Real TypeOrmCrudService.run() wrapping 42703 standard column -> "Unknown column '...' in query"
      let err42703Formatted: Error | undefined;
      try {
        await svc.runQuery(() =>
          Promise.reject(
            Object.assign(new Error('column "secret_col" does not exist'), {
              code: '42703',
            }),
          ),
        );
      } catch (e) {
        err42703Formatted = e as Error;
      }
      expect(err42703Formatted?.name).toBe('BadRequestException');
      expect(err42703Formatted?.message).toBe(
        "Unknown column 'secret_col' in query",
      );

      const s1 = nestTracer.startSpan('UsersController.getManyBase', {
        attributes: { component: '@nestjs/core' },
      });
      s1.setStatus({
        code: SpanStatusCode.ERROR,
        message: err42703Formatted?.message,
      });
      if (err42703Formatted) s1.recordException(err42703Formatted);
      s1.end();

      // 2. Real TypeOrmCrudService.run() wrapping 42703 raw driver message (non-\w column name)
      let err42703Raw: Error | undefined;
      try {
        await svc.runQuery(() =>
          Promise.reject(
            Object.assign(
              new Error('column "alice@example.com" does not exist'),
              { code: '42703' },
            ),
          ),
        );
      } catch (e) {
        err42703Raw = e as Error;
      }
      expect(err42703Raw?.name).toBe('BadRequestException');
      expect(err42703Raw?.message).toBe(
        'column "alice@example.com" does not exist',
      );

      const s2 = nestTracer.startSpan('UsersController.getManyBase', {
        attributes: { component: '@nestjs/core' },
      });
      s2.setStatus({
        code: SpanStatusCode.ERROR,
        message: err42703Raw?.message,
      });
      if (err42703Raw) s2.recordException(err42703Raw);
      s2.end();

      // 3. Real TypeOrmCrudService.run() wrapping 42703 arbitrary driver message (caught by run() frame)
      let err42703Arbitrary: Error | undefined;
      try {
        await svc.runQuery(() =>
          Promise.reject(
            Object.assign(new Error('cannot resolve alias bob_secret'), {
              code: '42703',
            }),
          ),
        );
      } catch (e) {
        err42703Arbitrary = e as Error;
      }
      expect(err42703Arbitrary?.name).toBe('BadRequestException');

      const s3 = nestTracer.startSpan('UsersController.getManyBase', {
        attributes: { component: '@nestjs/core' },
      });
      s3.setStatus({
        code: SpanStatusCode.ERROR,
        message: err42703Arbitrary?.message,
      });
      if (err42703Arbitrary) s3.recordException(err42703Arbitrary);
      s3.end();

      // 4. Status-only / stackless wrapped 42703 messages (relation-qualified and alias-qualified)
      const s4 = nestTracer.startSpan('UsersController.getManyBase', {
        attributes: { component: '@nestjs/core' },
      });
      s4.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'column "carol@example.com" of relation "users" does not exist',
      });
      s4.end();

      const s4b = nestTracer.startSpan('UsersController.getManyBase', {
        attributes: { component: '@nestjs/core' },
      });
      s4b.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'column entity."dave@example.com" does not exist',
      });
      s4b.end();

      // 5. Non-DB validation BadRequestException from @apso/crud-typeorm (createMany empty bulk) MUST be preserved
      let errValidation: Error | undefined;
      try {
        await svc.createMany({ parsed: {} } as never, { bulk: [] } as never);
      } catch (e) {
        errValidation = e as Error;
      }
      expect(errValidation?.name).toBe('BadRequestException');

      const s5 = nestTracer.startSpan('UsersController.createManyBase', {
        attributes: { component: '@nestjs/core' },
      });
      s5.setStatus({
        code: SpanStatusCode.ERROR,
        message: errValidation?.message,
      });
      if (errValidation) s5.recordException(errValidation);
      s5.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(6);

      for (const dbWrappedSpan of exported.slice(0, 3)) {
        expect(dbWrappedSpan.status.message).toBeUndefined();
        expect(dbWrappedSpan.events[0].attributes?.['exception.type']).toBe(
          'BadRequestException',
        );
        expect(dbWrappedSpan.events[0].attributes).not.toHaveProperty([
          'exception.message',
        ]);
        expect(dbWrappedSpan.events[0].attributes).not.toHaveProperty([
          'exception.stacktrace',
        ]);
      }
      expect(exported[3].status.message).toBeUndefined();
      expect(exported[4].status.message).toBeUndefined();

      // Non-DB validation error from @apso/crud-typeorm is preserved intact
      expect(exported[5].status.message).toBe(errValidation?.message);
      expect(exported[5].events[0].attributes?.['exception.message']).toBe(
        errValidation?.message,
      );
      expect(
        exported[5].events[0].attributes?.['exception.stacktrace'],
      ).toBeDefined();

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('secret_col');
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).not.toContain('bob_secret');
      expect(otlpJson).not.toContain('carol@example.com');
      expect(otlpJson).not.toContain('dave@example.com');
      await provider.shutdown();
    });

    it('strips SQL attributes from span.links without mutating original spans or links', async () => {
      const { mem, provider, rawSpans } = setupWrappedPipeline();
      const httpTracer = provider.getTracer('@opentelemetry/instrumentation-http');
      const dbTracer = provider.getTracer('synthetic-db');

      const linkedCtx = {
        traceId: '0123456789abcdef0123456789abcdef',
        spanId: '0123456789abcdef',
        traceFlags: 1,
      };
      const cleanLinkAttrs = { 'link.role': 'parent-batch' };
      const dirtyLinkAttrs = {
        'link.role': 'trigger',
        'db.statement': "SELECT * FROM users WHERE email = 'alice@example.com'",
        'db.query.text': "SELECT * FROM users WHERE email = 'alice@example.com'",
        'db.query.parameter.0': 'alice@example.com',
        'db.postgresql.values': ['alice@example.com'],
        'db.postgresql.plan': 'plan_alice',
        'db.mysql.values': ['alice@example.com'],
      };

      const httpSpan = httpTracer.startSpan('POST /api/jobs', {
        attributes: { 'http.route': '/api/jobs' },
        links: [
          { context: linkedCtx, attributes: { ...dirtyLinkAttrs } },
          { context: linkedCtx, attributes: { ...cleanLinkAttrs } },
        ],
      });
      httpSpan.end();

      const dbSpan = dbTracer.startSpan('db.query', {
        attributes: { 'db.system.name': 'postgresql' },
        links: [
          {
            context: linkedCtx,
            attributes: {
              'link.role': 'retry',
              'db.query.parameter.0': 'bob@example.com',
              'exception.message': 'Key (email)=(bob@example.com) already exists',
            },
          },
        ],
      });
      dbSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);
      expect(rawSpans).toHaveLength(2);

      // Exported HTTP span link has SQL attributes stripped, non-SQL preserved
      expect(exported[0].links).toHaveLength(2);
      expect(exported[0].links[0].attributes).toEqual({
        'link.role': 'trigger',
      });
      expect(exported[0].links[1].attributes).toEqual({
        'link.role': 'parent-batch',
      });

      // Exported DB span link has SQL and error attributes stripped
      expect(exported[1].links).toHaveLength(1);
      expect(exported[1].links[0].attributes).toEqual({
        'link.role': 'retry',
      });

      // Original spans and links were NOT mutated
      expect(rawSpans[0].links[0].attributes?.['db.query.parameter.0']).toBe(
        'alice@example.com',
      );
      expect(rawSpans[0].links[0].attributes?.['db.statement']).toContain(
        'alice@example.com',
      );
      expect(rawSpans[1].links[0].attributes?.['db.query.parameter.0']).toBe(
        'bob@example.com',
      );
      expect(rawSpans[1].links[0].attributes?.['exception.message']).toContain(
        'bob@example.com',
      );

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).not.toContain('bob@example.com');
      expect(otlpJson).not.toContain('plan_alice');
      await provider.shutdown();
    });

    it('preserves unrelated exception events on a non-DB span that also records a DB error while still redacting all DB span exceptions', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );
      const dbTracer = provider.getTracer('synthetic-db');

      const qfe = new QueryFailedError(
        'INSERT INTO users ...',
        ['alice@example.com'],
        new Error('Key (email)=(alice@example.com) already exists'),
      );
      const cleanupErr = new Error('cleanup failed');

      // 1. Non-DB span with BOTH a DB error event and an unrelated exception event
      const nestSpan = nestTracer.startSpan('UsersController.create', {
        attributes: { component: '@nestjs/core' },
      });
      nestSpan.recordException(qfe);
      nestSpan.setStatus({ code: SpanStatusCode.ERROR, message: qfe.message });
      nestSpan.recordException(cleanupErr);
      nestSpan.addEvent('cleanup-log', {
        note: 'rollback warning',
        'db.query.parameter.0': 'alice@example.com',
      });
      nestSpan.end();

      // 2. DB span with a generic Error exception event MUST still redact it
      const dbSpan = dbTracer.startSpan('db.insert', {
        attributes: { 'db.system.name': 'postgresql' },
      });
      dbSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'secret db failure for bob@example.com',
      });
      dbSpan.recordException(new Error('secret db failure for bob@example.com'));
      dbSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);

      // Non-DB span: status redacted, DB exception redacted, unrelated exceptions preserved
      const expNest = exported[0];
      expect(expNest.status.message).toBeUndefined();
      expect(expNest.events).toHaveLength(3);

      expect(expNest.events[0].attributes?.['exception.type']).toBe(
        'QueryFailedError',
      );
      expect(expNest.events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(expNest.events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      expect(expNest.events[1].attributes?.['exception.type']).toBe('Error');
      expect(expNest.events[1].attributes?.['exception.message']).toBe(
        'cleanup failed',
      );
      expect(
        expNest.events[1].attributes?.['exception.stacktrace'],
      ).toBeDefined();

      // Non-exception event with SQL attribute: SQL attribute stripped, non-SQL kept
      expect(expNest.events[2].attributes).toEqual({
        note: 'rollback warning',
      });

      // DB span: status and exception details remain redacted
      const expDb = exported[1];
      expect(expDb.status.message).toBeUndefined();
      expect(expDb.events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(expDb.events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).not.toContain('bob@example.com');
      expect(otlpJson).toContain('cleanup failed');
      expect(otlpJson).toContain('rollback warning');
      await provider.shutdown();
    });

    it('redacts DB error details on links of non-DB spans while preserving unrelated non-DB link errors', async () => {
      const { mem, provider, rawSpans } = setupWrappedPipeline();
      const httpTracer = provider.getTracer(
        '@opentelemetry/instrumentation-http',
      );

      const linkedCtx = {
        traceId: 'abcdef0123456789abcdef0123456789',
        spanId: 'abcdef0123456789',
        traceFlags: 1,
      };

      const httpSpan = httpTracer.startSpan('POST /api/sync', {
        attributes: { 'http.route': '/api/sync' },
        links: [
          {
            context: linkedCtx,
            attributes: {
              'link.role': 'db-failure',
              'exception.type': 'QueryFailedError',
              'exception.message':
                'Key (email)=(alice@example.com) already exists',
              'exception.stacktrace':
                'QueryFailedError: Key (email)=(alice@example.com) already exists\n    at QueryRunner.query',
            },
          },
          {
            context: linkedCtx,
            attributes: {
              'link.role': 'db-op',
              'db.system': 'postgresql',
              'exception.message': 'secret db error for bob@example.com',
            },
          },
          {
            context: linkedCtx,
            attributes: {
              'link.role': 'upstream-retry',
              'exception.type': 'Error',
              'exception.message': 'upstream timeout',
              'exception.stacktrace': 'Error: upstream timeout\n    at handler',
            },
          },
        ],
      });
      httpSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].links).toHaveLength(3);

      // Link 0 (QueryFailedError): message and stacktrace stripped, type and role kept
      expect(exported[0].links[0].attributes).toEqual({
        'link.role': 'db-failure',
        'exception.type': 'QueryFailedError',
      });

      // Link 1 (db.* attributes): exception.message stripped, db.system and role kept
      expect(exported[0].links[1].attributes).toEqual({
        'link.role': 'db-op',
        'db.system': 'postgresql',
      });

      // Link 2 (unrelated non-DB error): preserved intact
      expect(exported[0].links[2].attributes).toEqual({
        'link.role': 'upstream-retry',
        'exception.type': 'Error',
        'exception.message': 'upstream timeout',
        'exception.stacktrace': 'Error: upstream timeout\n    at handler',
      });

      // Original link attributes were not mutated
      expect(rawSpans[0].links[0].attributes?.['exception.message']).toContain(
        'alice@example.com',
      );
      expect(rawSpans[0].links[1].attributes?.['exception.message']).toContain(
        'bob@example.com',
      );

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).not.toContain('bob@example.com');
      expect(otlpJson).toContain('upstream timeout');
      await provider.shutdown();
    });

    it('redacts exception details and status message when a non-DB span exception event carries db.* attributes', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      const span = nestTracer.startSpan('UsersController.create', {
        attributes: { component: '@nestjs/core' },
      });
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'secret db failure for alice@example.com',
      });
      span.addEvent('exception', {
        'db.system': 'postgresql',
        'exception.type': 'Error',
        'exception.message': 'secret db failure for alice@example.com',
        'exception.stacktrace':
          'Error: secret db failure for alice@example.com\n    at UsersController.create',
      });
      span.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(1);
      expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events).toHaveLength(1);
      expect(exported[0].events[0].attributes).toEqual({
        'db.system': 'postgresql',
        'exception.type': 'Error',
      });
      expect(serializeToOtlpJson(exported)).not.toContain('alice@example.com');
      await provider.shutdown();
    });

    it('redacts exception details and status message when an exception event carries error.type SQLSTATE alongside exception.type Error', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );
      const httpTracer = provider.getTracer(
        '@opentelemetry/instrumentation-http',
      );

      const dbErrSpan = nestTracer.startSpan('UsersController.getById', {
        attributes: { component: '@nestjs/core' },
      });
      dbErrSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'invalid input syntax for type uuid: "alice@example.com"',
      });
      dbErrSpan.addEvent('exception', {
        'error.type': '22P02',
        'exception.type': 'Error',
        'exception.message':
          'invalid input syntax for type uuid: "alice@example.com"',
        'exception.stacktrace':
          'Error: invalid input syntax for type uuid: "alice@example.com"\n    at UsersController.getById',
      });
      dbErrSpan.end();

      // Ensure lowercase error.type: 'error' on a non-DB exception event is NOT misclassified
      const httpSpan = httpTracer.startSpan('GET /api/orders', {
        attributes: { 'http.route': '/api/orders' },
      });
      httpSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'upstream timeout',
      });
      httpSpan.addEvent('exception', {
        'error.type': 'error',
        'exception.type': 'Error',
        'exception.message': 'upstream timeout',
        'exception.stacktrace': 'Error: upstream timeout\n    at handler',
      });
      httpSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);

      expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes).toEqual({
        'error.type': '22P02',
        'exception.type': 'Error',
      });

      expect(exported[1].status.message).toBe('upstream timeout');
      expect(exported[1].events[0].attributes).toEqual({
        'error.type': 'error',
        'exception.type': 'Error',
        'exception.message': 'upstream timeout',
        'exception.stacktrace': 'Error: upstream timeout\n    at handler',
      });

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).toContain('upstream timeout');
      await provider.shutdown();
    });

    it('still runs fallback DB constraint redaction when generic error.type is "error", while preserving non-DB errors', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const httpTracer = provider.getTracer(
        '@opentelemetry/instrumentation-http',
      );

      // 1a. Exception event with generic error.type: 'error' + PG duplicate-key message -> redacted
      const eventSpan = httpTracer.startSpan('POST /api/users', {
        attributes: { 'http.route': '/api/users' },
      });
      const dupMsg =
        'duplicate key value violates unique constraint "users_email_key": Key (email)=(alice@example.com) already exists.';
      eventSpan.setStatus({ code: SpanStatusCode.ERROR, message: dupMsg });
      eventSpan.addEvent('exception', {
        'error.type': 'error',
        'exception.message': dupMsg,
        'exception.stacktrace': `Error: ${dupMsg}\n    at UsersController.create`,
      });
      eventSpan.end();

      // 1b. Span attributes with generic error.type: 'error' + PG duplicate-key status/message -> redacted
      const attrSpan = httpTracer.startSpan('POST /api/users', {
        attributes: {
          'http.route': '/api/users',
          'error.type': 'error',
          'error.message':
            'duplicate key value violates unique constraint "users_email_key": Key (email)=(bob@example.com) already exists.',
        },
      });
      attrSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message:
          'duplicate key value violates unique constraint "users_email_key": Key (email)=(bob@example.com) already exists.',
      });
      attrSpan.end();

      // 2. HTTP span + exception event with generic error.type: 'error' + non-DB message -> preserved
      const okSpan = httpTracer.startSpan('GET /api/orders', {
        attributes: {
          'http.route': '/api/orders',
          'error.type': 'error',
          'error.message': 'upstream timeout',
        },
      });
      okSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'upstream timeout',
      });
      okSpan.addEvent('exception', {
        'error.type': 'error',
        'exception.message': 'upstream timeout',
        'exception.stacktrace': 'Error: upstream timeout\n    at handler',
      });
      okSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(3);

      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes).toEqual({
        'error.type': 'error',
      });

      expect(exported[1].status.message).toBeUndefined();
      expect(exported[1].attributes).not.toHaveProperty(['error.message']);

      expect(exported[2].status.message).toBe('upstream timeout');
      expect(exported[2].attributes['error.message']).toBe('upstream timeout');
      expect(exported[2].events[0].attributes).toEqual({
        'error.type': 'error',
        'exception.message': 'upstream timeout',
        'exception.stacktrace': 'Error: upstream timeout\n    at handler',
      });

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).not.toContain('bob@example.com');
      expect(otlpJson).toContain('upstream timeout');
      await provider.shutdown();
    });

    it('redacts recordException(new Error(...)) carrying a Postgres constraint message while preserving non-DB recordException(new Error(...))', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );
      const httpTracer = provider.getTracer(
        '@opentelemetry/instrumentation-http',
      );

      const dupErr = new Error(
        'duplicate key value violates unique constraint "users_email_key": Key (email)=(alice@example.com) already exists.',
      );
      const dbErrSpan = nestTracer.startSpan('UsersController.create', {
        attributes: { component: '@nestjs/core' },
      });
      dbErrSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: dupErr.message,
      });
      dbErrSpan.recordException(dupErr);
      dbErrSpan.end();

      const nonDbErr = new Error('upstream timeout');
      const okSpan = httpTracer.startSpan('GET /api/orders', {
        attributes: { 'http.route': '/api/orders' },
      });
      okSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: nonDbErr.message,
      });
      okSpan.recordException(nonDbErr);
      okSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);

      expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes?.['exception.type']).toBe('Error');
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      expect(exported[1].status.message).toBe('upstream timeout');
      expect(exported[1].events[0].attributes?.['exception.type']).toBe('Error');
      expect(exported[1].events[0].attributes?.['exception.message']).toBe(
        'upstream timeout',
      );
      expect(
        exported[1].events[0].attributes?.['exception.stacktrace'],
      ).toBeDefined();

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).toContain('upstream timeout');
      await provider.shutdown();
    });

    it('redacts rethrown PostgreSQL 22* data-exception messages echoing customer literals', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );

      const pgMessages = [
        'invalid input syntax for type integer: "alice@example.com"',
        'invalid input syntax for type uuid: "bob@example.com"',
        'invalid input value for enum user_role: "carol@example.com"',
        'date/time field value out of range: "dave@example.com"',
        'malformed array literal: "eve@example.com"',
      ];

      for (const msg of pgMessages) {
        const err = new Error(msg);
        const span = nestTracer.startSpan('UsersController.findOne', {
          attributes: { component: '@nestjs/core' },
        });
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        span.recordException(err);
        span.end();
      }

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(pgMessages.length);
      for (const span of exported) {
        expect(span.status.code).toBe(SpanStatusCode.ERROR);
        expect(span.status.message).toBeUndefined();
        expect(span.events[0].attributes?.['exception.type']).toBe('Error');
        expect(span.events[0].attributes).not.toHaveProperty([
          'exception.message',
        ]);
        expect(span.events[0].attributes).not.toHaveProperty([
          'exception.stacktrace',
        ]);
      }

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).not.toContain('bob@example.com');
      expect(otlpJson).not.toContain('carol@example.com');
      expect(otlpJson).not.toContain('dave@example.com');
      expect(otlpJson).not.toContain('eve@example.com');
      await provider.shutdown();
    });

    it('redacts PGlite 22007 to_date errors wrapped via Error cause while preserving sibling non-DB exceptions', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const nestTracer = provider.getTracer(
        '@opentelemetry/instrumentation-nestjs-core',
      );
      const httpTracer = provider.getTracer(
        '@opentelemetry/instrumentation-http',
      );

      const Mod = Module as unknown as {
        new (id: string): {
          filename: string;
          paths: string[];
          require: (id: string) => unknown;
        };
        _nodeModulePaths: (dir: string) => string[];
      };
      const loader = new Mod(__filename);
      loader.filename = __filename;
      loader.paths = Mod._nodeModulePaths(path.dirname(__filename));
      const { PGlite } = loader.require('@electric-sql/pglite') as {
        PGlite: new () => {
          query: (sql: string, params?: unknown[]) => Promise<unknown>;
          close: () => Promise<void>;
        };
      };
      const db = new PGlite();
      let pgErr: Error | undefined;
      try {
        await db.query("SELECT to_date($1, 'MONTH')", ['alice@example.com']);
      } catch (e) {
        pgErr = e as Error;
      } finally {
        await db.close();
      }
      expect(pgErr).toBeDefined();
      expect(pgErr?.message).toContain('alice@example.com');

      const ErrorWithCause = Error as unknown as new (
        message?: string,
        options?: { cause?: unknown },
      ) => Error;

      // 1. Rethrown PGlite 22007 error via { cause } alongside an unrelated cleanup error
      const wrapped = new ErrorWithCause(pgErr?.message, { cause: pgErr });
      const span1 = nestTracer.startSpan('ReportsController.generate', {
        attributes: { component: '@nestjs/core' },
      });
      span1.setStatus({
        code: SpanStatusCode.ERROR,
        message: wrapped.message,
      });
      span1.recordException(wrapped);
      span1.recordException(new Error('cleanup failed'));
      span1.end();

      // 2. Arbitrary custom message wrapping PGlite error via { cause } (structural cause-chain detection)
      const customWrapped = new ErrorWithCause(
        'Could not process request for bob@example.com',
        { cause: pgErr },
      );
      const span2 = nestTracer.startSpan('ReportsController.export', {
        attributes: { component: '@nestjs/core' },
      });
      span2.setStatus({
        code: SpanStatusCode.ERROR,
        message: customWrapped.message,
      });
      span2.recordException(customWrapped);
      span2.end();

      // 3. Cyclic non-DB error must not loop and must preserve diagnostics
      const cyclicErr = new Error('cyclic non-db failure') as Error & {
        cause?: unknown;
      };
      cyclicErr.cause = cyclicErr;
      const span3 = httpTracer.startSpan('GET /api/check', {
        attributes: { 'http.route': '/api/check' },
      });
      span3.setStatus({
        code: SpanStatusCode.ERROR,
        message: cyclicErr.message,
      });
      span3.recordException(cyclicErr);
      span3.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(3);

      // Span 1: status and wrapped PGlite event redacted; sibling cleanup failed preserved
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events).toHaveLength(2);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);
      expect(exported[0].events[1].attributes?.['exception.message']).toBe(
        'cleanup failed',
      );
      expect(
        exported[0].events[1].attributes?.['exception.stacktrace'],
      ).toBeDefined();

      // Span 2: custom message wrapping DB error via cause is structurally redacted
      expect(exported[1].status.message).toBeUndefined();
      expect(exported[1].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[1].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      // Span 3: cyclic non-DB error preserved
      expect(exported[2].status.message).toBe('cyclic non-db failure');
      expect(exported[2].events[0].attributes?.['exception.message']).toBe(
        'cyclic non-db failure',
      );

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).not.toContain('bob@example.com');
      expect(otlpJson).toContain('cleanup failed');
      expect(otlpJson).toContain('cyclic non-db failure');
      await provider.shutdown();
    }, 30000); // PGlite starts in about 1 s alone, and slower when Jest workers run in parallel.

    it('redacts GraphQLError wrapping a DB error via originalError while preserving non-DB GraphQLError diagnostics', async () => {
      const { mem, provider } = setupWrappedPipeline();
      const gqlTracer = provider.getTracer(
        '@opentelemetry/instrumentation-graphql',
      );
      const ErrorWithCause = Error as unknown as new (
        message?: string,
        options?: { cause?: unknown },
      ) => Error;

      const pgErr = new PgDatabaseError(
        'custom failure for alice@example.com',
        20,
        'error',
      );
      pgErr.code = '22007';
      const resolverErr = new ErrorWithCause(
        'resolver failed for alice@example.com',
        { cause: pgErr },
      );
      const gqlDbErr = new GraphQLError(resolverErr.message, {
        originalError: resolverErr,
      });

      const dbGqlSpan = gqlTracer.startSpan('graphql.execute', {
        attributes: { 'graphql.operation.type': 'query' },
      });
      dbGqlSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: gqlDbErr.message,
      });
      dbGqlSpan.recordException(gqlDbErr);
      dbGqlSpan.end();

      const authErr = new Error('forbidden');
      const gqlAuthErr = new GraphQLError('forbidden', {
        originalError: authErr,
      });
      const authGqlSpan = gqlTracer.startSpan('graphql.execute', {
        attributes: { 'graphql.operation.type': 'query' },
      });
      authGqlSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: gqlAuthErr.message,
      });
      authGqlSpan.recordException(gqlAuthErr);
      authGqlSpan.end();

      await provider.forceFlush();

      const exported = mem.getFinishedSpans();
      expect(exported).toHaveLength(2);

      expect(exported[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(exported[0].status.message).toBeUndefined();
      expect(exported[0].events[0].attributes?.['exception.type']).toBe(
        'GraphQLError',
      );
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.message',
      ]);
      expect(exported[0].events[0].attributes).not.toHaveProperty([
        'exception.stacktrace',
      ]);

      expect(exported[1].status.message).toBe('forbidden');
      expect(exported[1].events[0].attributes?.['exception.type']).toBe(
        'GraphQLError',
      );
      expect(exported[1].events[0].attributes?.['exception.message']).toBe(
        'forbidden',
      );
      expect(
        exported[1].events[0].attributes?.['exception.stacktrace'],
      ).toBeDefined();

      const otlpJson = serializeToOtlpJson(exported);
      expect(otlpJson).not.toContain('alice@example.com');
      expect(otlpJson).toContain('forbidden');
      await provider.shutdown();
    });
  });
});

describe('OpenTelemetry 2 SDK', () => {
  const ENV_KEYS = [
    'OTEL_ENABLED',
    'APSO_TELEMETRY',
    'OTEL_SERVICE_NAME',
    'OTEL_SDK_DISABLED',
    'APSO_TRACE_SQL',
  ];
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    // Start from no global provider, so the SDK can register its own.
    api.trace.disable();
    api.context.disable();
    api.propagation.disable();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    api.trace.disable();
    api.context.disable();
    api.propagation.disable();
    jest.dontMock('@opentelemetry/exporter-trace-otlp-http');
    jest.restoreAllMocks();
  });

  it('[56.6] exports traces with the OpenTelemetry 2 SDK', async () => {
    process.env.OTEL_ENABLED = 'true';
    for (const key of ['APSO_TELEMETRY', 'OTEL_SERVICE_NAME', 'OTEL_SDK_DISABLED', 'APSO_TRACE_SQL']) {
      delete process.env[key];
    }
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    // The in-memory exporter stands in for the OTLP exporter. Its shutdown
    // clears the finished spans, so keep them for the assertions.
    const mem = new InMemorySpanExporter();
    jest.spyOn(mem, 'shutdown').mockResolvedValue(undefined);

    let tracingMod: { startTracing: () => void; shutdownTracing: () => Promise<void> } | undefined;
    let serviceName = '';
    jest.isolateModules(() => {
      // [53.10] mocks the SDK for the rest of this file. Load the real one.
      jest.dontMock('@opentelemetry/sdk-node');
      jest.doMock('@opentelemetry/exporter-trace-otlp-http', () => ({
        OTLPTraceExporter: jest.fn().mockImplementation(() => mem),
      }));
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      tracingMod = require('./tracing');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      serviceName = require('./utils/service-metadata').getServiceName('apso-service');
    });
    tracingMod?.startTracing();

    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining(`[otel] tracing enabled (service.name=${serviceName}`),
    );

    const tracer = api.trace.getTracer('@opentelemetry/instrumentation-pg');
    const span = tracer.startSpan('pg.query:SELECT appdb', {
      kind: api.SpanKind.CLIENT,
      attributes: {
        'db.system.name': 'postgresql',
        'db.namespace': 'appdb',
        'db.statement': "SELECT * FROM users WHERE email = 'alice@example.com'",
        'db.query.text': "SELECT * FROM users WHERE email = 'alice@example.com'",
      },
    });
    span.end();
    await tracingMod?.shutdownTracing();

    const exported = mem.getFinishedSpans();
    const pgSpan = exported.find(
      (s) => s.instrumentationScope.name === '@opentelemetry/instrumentation-pg',
    );
    expect(pgSpan).toBeDefined();
    expect(pgSpan?.name).toBe('pg.query:SELECT appdb');
    expect(pgSpan?.resource.attributes['service.name']).toBe(serviceName);
    expect(pgSpan?.attributes).toHaveProperty(['db.system.name'], 'postgresql');
    expect(pgSpan?.attributes).not.toHaveProperty(['db.statement']);
    expect(pgSpan?.attributes).not.toHaveProperty(['db.query.text']);
    // A fresh load of the SDK and all auto-instrumentations is slow when Jest
    // workers run in parallel.
  }, 60000);
});
