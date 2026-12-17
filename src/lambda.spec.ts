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
});
