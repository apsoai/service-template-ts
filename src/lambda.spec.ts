describe('lambda', () => {
  interface LambdaTestHarness {
    events: string[];
    MockAppModule: unknown;
    mockHttpInstance: Record<string, unknown>;
    mockNestApp: {
      init: jest.Mock;
      close: jest.Mock;
      getHttpAdapter: jest.Mock;
    };
    mockNestFactoryCreate: jest.Mock;
    mockConfigureNestApp: jest.Mock;
    mockUseApsoLogging: jest.Mock;
    mockServer: jest.Mock;
    mockServerlessExpress: jest.Mock;
    loadModule: () => Promise<{
      bootstrap: () => Promise<(event: any, context: any) => Promise<any>>;
      handler: (event: any, context: any) => Promise<any>;
    }>;
  }

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function setupHarness(): LambdaTestHarness {
    jest.resetModules();

    const events: string[] = [];
    const MockAppModule = class MockAppModule {};
    const mockHttpInstance = { name: 'mock-express-app' };
    const mockServer = jest.fn();

    const mockNestApp = {
      init: jest.fn(async () => {
        events.push('nestApp.init:start');
        await Promise.resolve();
        events.push('nestApp.init:end');
      }),
      close: jest.fn(async () => {
        events.push('nestApp.close');
      }),
      getHttpAdapter: jest.fn(() => ({
        getInstance: jest.fn(() => mockHttpInstance),
      })),
    };

    const mockNestFactoryCreate = jest.fn(async () => {
      events.push('NestFactory.create');
      return mockNestApp;
    });
    const mockUseApsoLogging = jest.fn(() => {
      events.push('useApsoLogging');
    });
    const mockConfigureNestApp = jest.fn(async () => {
      events.push('configureNestApp:start');
      await Promise.resolve();
      events.push('configureNestApp:end');
    });
    const mockServerlessExpress = jest.fn(() => {
      events.push('serverlessExpress');
      return mockServer;
    });

    jest.doMock('./tracing', () => {
      events.push('import:tracing');
      return {};
    });
    jest.doMock('./app.module.rest', () => {
      events.push('import:app.module.rest');
      return { AppModule: MockAppModule };
    });
    jest.doMock('@nestjs/core', () => {
      events.push('import:@nestjs/core');
      return {
        NestFactory: {
          create: mockNestFactoryCreate,
        },
      };
    });
    jest.doMock('@apso/logging', () => ({
      useApsoLogging: mockUseApsoLogging,
    }));
    jest.doMock('./config/nest-app.config', () => ({
      configureNestApp: mockConfigureNestApp,
    }));
    jest.doMock('@vendia/serverless-express', () => ({
      configure: mockServerlessExpress,
    }));

    return {
      events,
      MockAppModule,
      mockHttpInstance,
      mockNestApp,
      mockNestFactoryCreate,
      mockConfigureNestApp,
      mockUseApsoLogging,
      mockServer,
      mockServerlessExpress,
      loadModule: () => import('./lambda') as any,
    };
  }

  afterEach(() => {
    jest.dontMock('./tracing');
    jest.dontMock('./app.module.rest');
    jest.dontMock('@nestjs/core');
    jest.dontMock('@apso/logging');
    jest.dontMock('./config/nest-app.config');
    jest.dontMock('@vendia/serverless-express');
    jest.resetModules();
    jest.clearAllMocks();
  });

  it('[38.1] initializes and caches the Nest serverless-express server via bootstrap', async () => {
    const harness = setupHarness();
    const { bootstrap } = await harness.loadModule();

    const firstServer = await bootstrap();
    const secondServer = await bootstrap();

    expect(harness.events.indexOf('import:tracing')).toBe(0);
    expect(harness.mockNestFactoryCreate).toHaveBeenCalledTimes(1);
    expect(harness.mockNestFactoryCreate).toHaveBeenCalledWith(
      harness.MockAppModule,
      {
        bufferLogs: true,
        abortOnError: false,
      },
    );
    expect(harness.mockUseApsoLogging).toHaveBeenCalledTimes(1);
    expect(harness.mockUseApsoLogging).toHaveBeenCalledWith(
      harness.mockNestApp,
    );
    expect(harness.mockConfigureNestApp).toHaveBeenCalledTimes(1);
    expect(harness.mockConfigureNestApp).toHaveBeenCalledWith(
      harness.mockNestApp,
    );
    expect(harness.mockNestApp.init).toHaveBeenCalledTimes(1);
    expect(harness.mockServerlessExpress).toHaveBeenCalledTimes(1);
    expect(harness.mockServerlessExpress).toHaveBeenCalledWith({
      app: harness.mockHttpInstance,
    });
    expect(
      harness.events.slice(harness.events.indexOf('NestFactory.create')),
    ).toEqual([
      'NestFactory.create',
      'useApsoLogging',
      'configureNestApp:start',
      'configureNestApp:end',
      'nestApp.init:start',
      'nestApp.init:end',
      'serverlessExpress',
    ]);
    expect(firstServer).toBe(harness.mockServer);
    expect(secondServer).toBe(firstServer);
  });

  it('[38.2] reuses the cached server in handler without re-initializing Nest', async () => {
    const harness = setupHarness();
    const { bootstrap, handler } = await harness.loadModule();

    await bootstrap();

    const event = { httpMethod: 'GET', path: '/health' };
    const context = { awsRequestId: 'req-38-2' };
    const expectedResponse = { statusCode: 200, body: 'I am up!' };
    harness.mockServer.mockResolvedValueOnce(expectedResponse);

    const response = await handler(event, context);

    expect(harness.mockNestFactoryCreate).toHaveBeenCalledTimes(1);
    expect(harness.mockServer).toHaveBeenCalledTimes(1);
    expect(harness.mockServer).toHaveBeenCalledWith(event, context);
    expect(response).toEqual(expectedResponse);
  });

  it('[38.3] deduplicates concurrent bootstrap calls so Nest initializes only once', async () => {
    const harness = setupHarness();
    const deferredCreate = createDeferred<typeof harness.mockNestApp>();
    harness.mockNestFactoryCreate.mockImplementationOnce(
      () => deferredCreate.promise,
    );

    const { bootstrap } = await harness.loadModule();

    const firstCall = bootstrap();
    const secondCall = bootstrap();

    expect(harness.mockNestFactoryCreate).toHaveBeenCalledTimes(1);

    deferredCreate.resolve(harness.mockNestApp);
    const [firstServer, secondServer] = await Promise.all([
      firstCall,
      secondCall,
    ]);

    expect(harness.mockNestFactoryCreate).toHaveBeenCalledTimes(1);
    expect(harness.mockServerlessExpress).toHaveBeenCalledTimes(1);
    expect(firstServer).toBe(harness.mockServer);
    expect(secondServer).toBe(firstServer);
  });

  it('[38.4] rejects bootstrap without caching a server when Nest initialization fails', async () => {
    const harness = setupHarness();
    harness.mockNestApp.init.mockRejectedValueOnce(
      new Error('Database connection failed'),
    );
    harness.mockNestApp.close.mockRejectedValueOnce(
      new Error('Cleanup failure'),
    );

    const { bootstrap } = await harness.loadModule();

    await expect(bootstrap()).rejects.toThrow('Database connection failed');

    expect(harness.mockNestApp.close).toHaveBeenCalledTimes(1);
    expect(harness.mockServerlessExpress).not.toHaveBeenCalled();

    const recoveredServer = await bootstrap();
    const cachedAfterRecovery = await bootstrap();

    expect(harness.mockNestFactoryCreate).toHaveBeenCalledTimes(2);
    expect(harness.mockServerlessExpress).toHaveBeenCalledTimes(1);
    expect(recoveredServer).toBe(harness.mockServer);
    expect(cachedAfterRecovery).toBe(recoveredServer);
  });

  it('[38.8] initializes once and reuses server when handler is invoked without prior bootstrap', async () => {
    const harness = setupHarness();
    const { handler } = await harness.loadModule();

    const firstEvent = { httpMethod: 'GET', path: '/health' };
    const firstContext = { awsRequestId: 'req-38-8-1' };
    const secondEvent = { httpMethod: 'GET', path: '/health' };
    const secondContext = { awsRequestId: 'req-38-8-2' };

    const firstExpected = { statusCode: 200, body: 'first' };
    const secondExpected = { statusCode: 200, body: 'second' };
    harness.mockServer
      .mockResolvedValueOnce(firstExpected)
      .mockResolvedValueOnce(secondExpected);

    const firstResponse = await handler(firstEvent, firstContext);
    const secondResponse = await handler(secondEvent, secondContext);

    expect(harness.mockNestFactoryCreate).toHaveBeenCalledTimes(1);
    expect(harness.mockServerlessExpress).toHaveBeenCalledTimes(1);
    expect(harness.mockServer).toHaveBeenCalledTimes(2);
    expect(harness.mockServer).toHaveBeenNthCalledWith(
      1,
      firstEvent,
      firstContext,
    );
    expect(harness.mockServer).toHaveBeenNthCalledWith(
      2,
      secondEvent,
      secondContext,
    );
    expect(firstResponse).toEqual(firstExpected);
    expect(secondResponse).toEqual(secondExpected);
  });

  it('destroys an initialized TypeORM DataSource when a later provider throws inside NestFactory.create', async () => {
    jest.resetModules();

    const { Module } = await import('@nestjs/common');
    const { TypeOrmModule } = await import('@nestjs/typeorm');
    const { DataSource } = await import('typeorm');
    const { initializeTrackedDataSource, isBootstrapAborted } = await import(
      './config/datasource-lifecycle'
    );

    const createdDataSources: Array<{
      id: number;
      isInitialized: boolean;
      initialize: jest.Mock;
      destroy: jest.Mock;
      manager: Record<string, unknown>;
    }> = [];
    let attempt = 0;

    const createFakeDataSource = () => {
      const id = createdDataSources.length + 1;
      const ds = {
        id,
        isInitialized: false,
        manager: {},
        initialize: jest.fn(async function (this: any) {
          this.isInitialized = true;
          return this;
        }),
        destroy: jest.fn(async function (this: any) {
          this.isInitialized = false;
        }),
      };
      createdDataSources.push(ds);
      return ds;
    };

    @Module({
      imports: [
        TypeOrmModule.forRootAsync({
          useFactory: () => ({
            type: 'postgres',
            toRetry: () => !isBootstrapAborted(),
          }),
          dataSourceFactory: async () =>
            initializeTrackedDataSource(createFakeDataSource() as any) as any,
        }),
      ],
      providers: [
        {
          provide: 'LATE_PROVIDER',
          inject: [DataSource],
          useFactory: (dataSource: { isInitialized: boolean }) => {
            attempt += 1;
            expect(dataSource.isInitialized).toBe(true);
            if (attempt === 1) {
              throw new Error('Late provider failed during NestFactory.create');
            }
            return { ready: true };
          },
        },
      ],
    })
    class TestAppModule {}

    const mockServer = jest.fn().mockResolvedValue({ statusCode: 200 });
    jest.doMock('./tracing', () => ({}));
    jest.doMock('./app.module.rest', () => ({ AppModule: TestAppModule }));
    jest.doMock('@apso/logging', () => ({ useApsoLogging: jest.fn() }));
    jest.doMock('./config/nest-app.config', () => ({
      configureNestApp: jest.fn().mockResolvedValue(undefined),
    }));
    jest.doMock('@vendia/serverless-express', () => ({
      configure: jest.fn(() => mockServer),
    }));

    const { bootstrap, handler } = (await import('./lambda')) as any;

    await expect(bootstrap()).rejects.toThrow(
      'Late provider failed during NestFactory.create',
    );

    expect(createdDataSources).toHaveLength(1);
    expect(createdDataSources[0].initialize).toHaveBeenCalledTimes(1);
    expect(createdDataSources[0].destroy).toHaveBeenCalledTimes(1);
    expect(createdDataSources[0].isInitialized).toBe(false);

    // Retry via legacy handler in the same process: creates a fresh DataSource
    // without leaking the previous pool.
    const response = await handler({ httpMethod: 'GET', path: '/health' }, {});
    expect(response).toEqual({ statusCode: 200 });
    expect(createdDataSources).toHaveLength(2);
    expect(createdDataSources[0].isInitialized).toBe(false);
    expect(createdDataSources[0].destroy).toHaveBeenCalledTimes(1);
    expect(createdDataSources[1].isInitialized).toBe(true);
    expect(createdDataSources[1].destroy).not.toHaveBeenCalled();

    // Clean up the live second DataSource created during the successful boot.
    await createdDataSources[1].destroy();
  });

  it('rejects promptly without hanging when a sibling provider throws while DataSource.initialize is stalled, allows retry, and destroys the stalled DataSource once it settles', async () => {
    jest.resetModules();

    const { Module } = await import('@nestjs/common');
    const { TypeOrmModule } = await import('@nestjs/typeorm');
    const { initializeTrackedDataSource, isBootstrapAborted } = await import(
      './config/datasource-lifecycle'
    );

    const stalledInitGate = createDeferred<void>();
    const stalledDestroyDone = createDeferred<void>();
    let attempt = 0;
    const createdDataSources: Array<{
      isInitialized: boolean;
      initialize: jest.Mock;
      destroy: jest.Mock;
      manager: Record<string, unknown>;
    }> = [];

    const createDataSource = () => {
      const idx = createdDataSources.length;
      const ds = {
        isInitialized: false,
        manager: {},
        initialize: jest.fn(async function (this: any) {
          if (idx === 0) {
            await stalledInitGate.promise;
          }
          this.isInitialized = true;
          return this;
        }),
        destroy: jest.fn(async function (this: any) {
          await Promise.resolve();
          this.isInitialized = false;
          if (idx === 0) {
            stalledDestroyDone.resolve();
          }
        }),
      };
      createdDataSources.push(ds);
      return ds;
    };

    @Module({
      imports: [
        TypeOrmModule.forRootAsync({
          useFactory: () => ({
            type: 'postgres',
            toRetry: () => !isBootstrapAborted(),
          }),
          dataSourceFactory: async () =>
            initializeTrackedDataSource(createDataSource() as any) as any,
        }),
      ],
      providers: [
        {
          provide: 'FAILING_SIBLING',
          useFactory: async () => {
            attempt += 1;
            await Promise.resolve();
            if (attempt === 1) {
              throw new Error('Sibling provider failed while DB init in flight');
            }
            return { ready: true };
          },
        },
      ],
    })
    class RaceTestAppModule {}

    const mockServer = jest.fn().mockResolvedValue({ statusCode: 200 });
    jest.doMock('./tracing', () => ({}));
    jest.doMock('./app.module.rest', () => ({ AppModule: RaceTestAppModule }));
    jest.doMock('@apso/logging', () => ({ useApsoLogging: jest.fn() }));
    jest.doMock('./config/nest-app.config', () => ({
      configureNestApp: jest.fn().mockResolvedValue(undefined),
    }));
    jest.doMock('@vendia/serverless-express', () => ({
      configure: jest.fn(() => mockServer),
    }));

    const { bootstrap } = (await import('./lambda')) as any;

    // stalledInitGate is NOT resolved: bootstrap() must reject promptly rather
    // than hanging on the stalled DB connect.
    await expect(bootstrap()).rejects.toThrow(
      'Sibling provider failed while DB init in flight',
    );
    expect(createdDataSources).toHaveLength(1);
    expect(createdDataSources[0].initialize).toHaveBeenCalledTimes(1);
    expect(createdDataSources[0].destroy).not.toHaveBeenCalled();

    // bootstrapPromise was cleared immediately, so retry succeeds while attempt
    // 1's stalled initialize() is still pending.
    const recoveredServer = await bootstrap();
    expect(recoveredServer).toBe(mockServer);
    expect(createdDataSources).toHaveLength(2);
    expect(createdDataSources[1].isInitialized).toBe(true);

    // Once the stalled initialize() eventually settles, it is automatically
    // destroyed exactly once without affecting the healthy retry DataSource.
    stalledInitGate.resolve();
    await stalledDestroyDone.promise;
    await Promise.resolve();

    expect(createdDataSources[0].destroy).toHaveBeenCalledTimes(1);
    expect(createdDataSources[0].isInitialized).toBe(false);
    expect(createdDataSources[1].isInitialized).toBe(true);
    expect(createdDataSources[1].destroy).not.toHaveBeenCalled();

    await createdDataSources[1].destroy();
  });

  it('disconnects a partially opened driver pool when dataSource.initialize fails before isInitialized is set', async () => {
    jest.resetModules();

    const { Module } = await import('@nestjs/common');
    const { TypeOrmModule } = await import('@nestjs/typeorm');
    const { initializeTrackedDataSource } = await import(
      './config/datasource-lifecycle'
    );

    const events: string[] = [];
    let attempt = 0;
    const createdDataSources: Array<{
      isInitialized: boolean;
      initialize: jest.Mock;
      destroy: jest.Mock;
      driver: {
        poolOpen: boolean;
        disconnect: jest.Mock;
      };
      manager: Record<string, unknown>;
    }> = [];

    const createPartialInitDataSource = () => {
      attempt += 1;
      const shouldFailStartupQuery = attempt === 1;
      const ds = {
        isInitialized: false,
        manager: {},
        driver: {
          poolOpen: false,
          disconnect: jest.fn(async function (this: any) {
            events.push('driver.disconnect');
            this.poolOpen = false;
          }),
        },
        initialize: jest.fn(async function (this: any) {
          events.push('driver.connect');
          this.driver.poolOpen = true;
          if (shouldFailStartupQuery) {
            // Simulate SELECT version() failing before DataSource sets isInitialized = true.
            throw new Error('Startup query SELECT version() failed');
          }
          this.isInitialized = true;
          return this;
        }),
        destroy: jest.fn(async function (this: any) {
          events.push('dataSource.destroy');
          this.driver.poolOpen = false;
          this.isInitialized = false;
        }),
      };
      createdDataSources.push(ds);
      return ds;
    };

    @Module({
      imports: [
        TypeOrmModule.forRootAsync({
          useFactory: () => ({
            type: 'postgres',
            retryAttempts: 1,
            retryDelay: 0,
            toRetry: () => false,
          }),
          dataSourceFactory: async () =>
            initializeTrackedDataSource(
              createPartialInitDataSource() as any,
            ) as any,
        }),
      ],
    })
    class PartialInitAppModule {}

    const mockServer = jest.fn().mockResolvedValue({ statusCode: 200 });
    jest.doMock('./tracing', () => ({}));
    jest.doMock('./app.module.rest', () => ({
      AppModule: PartialInitAppModule,
    }));
    jest.doMock('@apso/logging', () => ({ useApsoLogging: jest.fn() }));
    jest.doMock('./config/nest-app.config', () => ({
      configureNestApp: jest.fn().mockResolvedValue(undefined),
    }));
    jest.doMock('@vendia/serverless-express', () => ({
      configure: jest.fn(() => mockServer),
    }));

    const { bootstrap, handler } = (await import('./lambda')) as any;

    await expect(bootstrap()).rejects.toThrow(
      'Startup query SELECT version() failed',
    );

    expect(createdDataSources).toHaveLength(1);
    expect(createdDataSources[0].isInitialized).toBe(false);
    expect(createdDataSources[0].destroy).not.toHaveBeenCalled();
    expect(createdDataSources[0].driver.disconnect).toHaveBeenCalledTimes(1);
    expect(createdDataSources[0].driver.poolOpen).toBe(false);
    expect(events).toEqual(['driver.connect', 'driver.disconnect']);

    // Retry succeeds cleanly with a fresh DataSource and no leaked pool.
    const response = await handler({ httpMethod: 'GET', path: '/health' }, {});
    expect(response).toEqual({ statusCode: 200 });
    expect(createdDataSources).toHaveLength(2);
    expect(createdDataSources[0].driver.poolOpen).toBe(false);
    expect(createdDataSources[1].isInitialized).toBe(true);
    expect(createdDataSources[1].driver.poolOpen).toBe(true);

    await createdDataSources[1].destroy();
  });
});

describe('lambda app module selection', () => {
  const fs = jest.requireActual('fs') as typeof import('fs');
  const os = jest.requireActual('os') as typeof import('os');
  const path = jest.requireActual('path') as typeof import('path');

  let tmpDir: string;
  let loaded: string[];
  let RestAppModule: unknown;
  let GraphQLAppModule: unknown;
  let mockNestFactoryCreate: jest.Mock;

  function writeApsorc(content: Record<string, unknown>) {
    fs.writeFileSync(path.join(tmpDir, '.apsorc'), JSON.stringify(content));
  }

  beforeEach(() => {
    jest.resetModules();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apsorc-lambda-'));
    jest.spyOn(process, 'cwd').mockReturnValue(tmpDir);
    loaded = [];
    RestAppModule = class RestAppModule {};
    GraphQLAppModule = class GraphQLAppModule {};
    const mockNestApp = {
      init: jest.fn(async () => undefined),
      close: jest.fn(async () => undefined),
      getHttpAdapter: jest.fn(() => ({ getInstance: jest.fn(() => ({})) })),
    };
    mockNestFactoryCreate = jest.fn(async () => mockNestApp);

    jest.doMock('./tracing', () => ({}));
    jest.doMock('./app.module.rest', () => {
      loaded.push('./app.module.rest');
      return { AppModule: RestAppModule };
    });
    jest.doMock('./app.module.graphql', () => {
      loaded.push('./app.module.graphql');
      return { AppModule: GraphQLAppModule };
    });
    jest.doMock('@nestjs/core', () => ({
      NestFactory: { create: mockNestFactoryCreate },
    }));
    jest.doMock('@apso/logging', () => ({ useApsoLogging: jest.fn() }));
    jest.doMock('./config/nest-app.config', () => ({
      configureNestApp: jest.fn(async () => undefined),
    }));
    jest.doMock('@vendia/serverless-express', () => ({
      configure: jest.fn(() => jest.fn()),
    }));
  });

  afterEach(() => {
    for (const name of [
      './tracing',
      './app.module.rest',
      './app.module.graphql',
      '@nestjs/core',
      '@apso/logging',
      './config/nest-app.config',
      '@vendia/serverless-express',
    ]) {
      jest.dontMock(name);
    }
    jest.restoreAllMocks();
    jest.resetModules();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    ['GraphQL', './app.module.graphql', './app.module.rest'],
    ['  graphql  ', './app.module.graphql', './app.module.rest'],
    ['Rest', './app.module.rest', './app.module.graphql'],
  ])(
    '[63.3] apiType %p makes bootstrap create the AppModule from %s',
    async (apiType, moduleFile, other) => {
      writeApsorc({ apiType });
      const { bootstrap } = (await import('./lambda')) as any;

      await bootstrap();

      const expected =
        moduleFile === './app.module.graphql' ? GraphQLAppModule : RestAppModule;
      expect(mockNestFactoryCreate).toHaveBeenCalledTimes(1);
      expect(mockNestFactoryCreate.mock.calls[0][0]).toBe(expected);
      expect(loaded).toContain(moduleFile);
      expect(loaded).not.toContain(other);
    },
  );

  it('[63.11] rejects on an unsupported apiType and retries after .apsorc is fixed', async () => {
    writeApsorc({ apiType: 'soap' });
    const { bootstrap } = (await import('./lambda')) as any;

    await expect(bootstrap()).rejects.toThrow(
      'Unsupported apiType "soap" in .apsorc. Use "rest" or "graphql".',
    );
    expect(mockNestFactoryCreate).not.toHaveBeenCalled();
    expect(loaded).toEqual([]);

    writeApsorc({ apiType: 'rest' });
    await bootstrap();

    expect(mockNestFactoryCreate).toHaveBeenCalledTimes(1);
    expect(mockNestFactoryCreate.mock.calls[0][0]).toBe(RestAppModule);
    expect(loaded).toEqual(['./app.module.rest']);
  });
});
