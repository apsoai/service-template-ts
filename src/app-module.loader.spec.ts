import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe('app-module.loader', () => {
  let tmpDir: string;
  let loaded: string[];

  function writeApsorc(content: string) {
    fs.writeFileSync(path.join(tmpDir, '.apsorc'), content);
  }

  function loadLoader(): typeof import('./app-module.loader') {
    return require('./app-module.loader');
  }

  beforeEach(() => {
    jest.resetModules();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apsorc-'));
    jest.spyOn(process, 'cwd').mockReturnValue(tmpDir);
    loaded = [];
    jest.doMock('./app.module.rest', () => {
      loaded.push('./app.module.rest');
      return { AppModule: class RestAppModule {} };
    });
    jest.doMock('./app.module.graphql', () => {
      loaded.push('./app.module.graphql');
      return { AppModule: class GraphQLAppModule {} };
    });
  });

  afterEach(() => {
    jest.dontMock('./app.module.rest');
    jest.dontMock('./app.module.graphql');
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    ['{"apiType": "soap"}', '"soap"'],
    ['{"apiType": ""}', '""'],
    ['{"apiType": null}', 'null'],
    ['{"apiType": 123}', '123'],
  ])(
    '[63.4] throws a clear error for .apsorc %s and loads no app module',
    (json, shown) => {
      writeApsorc(json);
      const { loadAppModule } = loadLoader();

      expect(() => loadAppModule()).toThrow(
        `Unsupported apiType ${shown} in .apsorc. Use "rest" or "graphql".`,
      );
      expect(loaded).toEqual([]);
    },
  );

  it('[63.10] throws "Cannot read .apsorc:" when .apsorc is not valid JSON', () => {
    writeApsorc('{ not json');
    const { loadAppModule } = loadLoader();

    expect(() => loadAppModule()).toThrow(/^Cannot read \.apsorc:/);
    expect(loaded).toEqual([]);
  });

  it('[63.10] throws "Cannot read .apsorc:" when the .apsorc root is not an object', () => {
    writeApsorc('["graphql"]');
    const { loadAppModule } = loadLoader();

    expect(() => loadAppModule()).toThrow(/^Cannot read \.apsorc:/);
    expect(loaded).toEqual([]);
  });

  it('[63.1] returns rest and loads only the REST module when .apsorc has no apiType', () => {
    writeApsorc('{"version": 2, "entities": []}');
    const { getApiType, loadAppModule } = loadLoader();

    expect(getApiType()).toBe('rest');
    expect((loadAppModule() as any).name).toBe('RestAppModule');
    expect(loaded).toEqual(['./app.module.rest']);
  });

  it('[63.1] returns rest when there is no .apsorc file', () => {
    const { getApiType } = loadLoader();

    expect(getApiType()).toBe('rest');
  });

  it.each([['graphql'], ['GraphQL'], ['  graphql  ']])(
    '[63.2] loads only the GraphQL module for apiType %p',
    (apiType) => {
      writeApsorc(JSON.stringify({ apiType }));
      const { getApiType, loadAppModule } = loadLoader();

      expect(getApiType()).toBe('graphql');
      expect((loadAppModule() as any).name).toBe('GraphQLAppModule');
      expect(loaded).toEqual(['./app.module.graphql']);
    },
  );

  it('[63.11] reads .apsorc again on each call', () => {
    writeApsorc('{"apiType": "soap"}');
    const { getApiType } = loadLoader();
    expect(() => getApiType()).toThrow('Unsupported apiType "soap"');

    writeApsorc('{"apiType": "rest"}');
    expect(getApiType()).toBe('rest');
  });
});
