import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.setTimeout(60000);

describe('lambda-entry ESM entrypoint', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const srcEntryPath = path.join(repoRoot, 'src', 'lambda-entry.mjs');

  function withTempDir<T>(prefix: string, fn: (tmpDir: string) => T): T {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    try {
      return fn(tmpDir);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  function runNodeEsm(script: string, extraEnv: Record<string, string> = {}) {
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...extraEnv,
      },
    });
  }

  it('[38.5] awaits bootstrap during lambda-entry.mjs ESM load before handler is invoked', () => {
    withTempDir('lambda-entry-38-5-', (tmpDir) => {
      const entryCopy = path.join(tmpDir, 'lambda-entry.mjs');
      fs.copyFileSync(srcEntryPath, entryCopy);

      fs.writeFileSync(
        path.join(tmpDir, 'lambda.js'),
        [
          'let initialized = false;',
          'exports.bootstrap = async () => {',
          '  globalThis.__events.push("bootstrap:start");',
          '  await new Promise((resolve) => setTimeout(resolve, 40));',
          '  initialized = true;',
          '  globalThis.__events.push("bootstrap:end");',
          '  return { initialized };',
          '};',
          'exports.handler = async (event, context) => {',
          '  globalThis.__events.push("handler:called");',
          '  return {',
          '    statusCode: 200,',
          '    initialized,',
          '    event,',
          '    context,',
          '    events: [...globalThis.__events],',
          '  };',
          '};',
        ].join('\n'),
      );

      const script = [
        'import { pathToFileURL } from "node:url";',
        'globalThis.__events = [];',
        'const mod = await import(pathToFileURL(process.env.ENTRY_PATH).href);',
        'const eventsAfterImport = [...globalThis.__events];',
        'const event = { httpMethod: "GET", path: "/items" };',
        'const context = { awsRequestId: "ctx-38-5" };',
        'const response = await mod.handler(event, context);',
        'process.stdout.write(JSON.stringify({ eventsAfterImport, response }));',
      ].join('\n');

      const result = runNodeEsm(script, { ENTRY_PATH: entryCopy });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      const parsed = JSON.parse(result.stdout);
      expect(parsed).toEqual({
        eventsAfterImport: ['bootstrap:start', 'bootstrap:end'],
        response: {
          statusCode: 200,
          initialized: true,
          event: { httpMethod: 'GET', path: '/items' },
          context: { awsRequestId: 'ctx-38-5' },
          events: ['bootstrap:start', 'bootstrap:end', 'handler:called'],
        },
      });
    });
  });

  it('[38.6] fails lambda-entry.mjs ESM load when top-level bootstrap rejects', () => {
    withTempDir('lambda-entry-38-6-', (tmpDir) => {
      const entryCopy = path.join(tmpDir, 'lambda-entry.mjs');
      fs.copyFileSync(srcEntryPath, entryCopy);

      fs.writeFileSync(
        path.join(tmpDir, 'lambda.js'),
        [
          'exports.bootstrap = async () => {',
          '  await new Promise((resolve) => setTimeout(resolve, 10));',
          '  throw new Error("Init boot failed");',
          '};',
          'exports.handler = async () => {',
          '  process.stderr.write("HANDLER_INVOKED");',
          '  return { statusCode: 200 };',
          '};',
        ].join('\n'),
      );

      const script = [
        'import { pathToFileURL } from "node:url";',
        'try {',
        '  await import(pathToFileURL(process.env.ENTRY_PATH).href);',
        '  process.exit(2);',
        '} catch (error) {',
        '  process.stdout.write(JSON.stringify({ message: error?.message }));',
        '}',
      ].join('\n');

      const result = runNodeEsm(script, { ENTRY_PATH: entryCopy });

      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain('HANDLER_INVOKED');
      expect(JSON.parse(result.stdout)).toEqual({
        message: 'Init boot failed',
      });
    });
  });

  it('[38.7] emits dist/lambda-entry.mjs during npm run build and serves GET /health', () => {
    const nestCli = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'nest-cli.json'), 'utf8'),
    );
    expect(nestCli.compilerOptions?.assets).toContain('lambda-entry.mjs');

    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });

    const distEntryPath = path.join(repoRoot, 'dist', 'lambda-entry.mjs');
    const distLambdaPath = path.join(repoRoot, 'dist', 'lambda.js');

    expect(fs.existsSync(distEntryPath)).toBe(true);
    expect(fs.existsSync(distLambdaPath)).toBe(true);
    expect(fs.readFileSync(distEntryPath, 'utf8')).toBe(
      fs.readFileSync(srcEntryPath, 'utf8'),
    );

    withTempDir('lambda-entry-38-7-', (tmpDir) => {
      const outPath = path.join(tmpDir, 'result.json');
      const script = [
        'import fs from "node:fs";',
        'import { pathToFileURL } from "node:url";',
        'const mod = await import(pathToFileURL(process.env.ENTRY_PATH).href);',
        'if (typeof mod.handler !== "function") {',
        '  throw new Error("handler export missing");',
        '}',
        'const response = await mod.handler(',
        '  {',
        '    httpMethod: "GET",',
        '    path: "/health",',
        '    headers: {},',
        '    requestContext: { identity: {} },',
        '  },',
        '  { awsRequestId: "ctx-38-7" },',
        ');',
        'fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(response));',
        'process.exit(0);',
      ].join('\n');

      const result = runNodeEsm(script, {
        ENTRY_PATH: distEntryPath,
        OUT_PATH: outPath,
        DATABASE_TYPE: 'none',
        APSO_TELEMETRY: 'off',
      });

      if (result.status !== 0) {
        throw new Error(
          `ESM boot failed (status=${result.status}): ${result.stderr || result.stdout}`,
        );
      }
      const response = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('I am up!');
    });
  });

  it('destroys in-memory TypeORM DataSource when NestFactory.create fails after DB connect and allows retry', () => {
    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });

    const distAppModulePath = path.join(repoRoot, 'dist', 'app.module.rest.js');
    const distLambdaPath = path.join(repoRoot, 'dist', 'lambda.js');

    withTempDir('lambda-pglite-cleanup-', (tmpDir) => {
      const outPath = path.join(tmpDir, 'result.json');
      const script = [
        'import "reflect-metadata";',
        'import fs from "node:fs";',
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'const { DataSource } = require("typeorm");',
        'const { PGliteInstance } = require("typeorm-pglite/dist/pglite-instance");',
        'const { AppModule } = require(process.env.APP_MODULE_PATH);',
        'const { handler } = require(process.env.LAMBDA_PATH);',
        'const seenDataSources = [];',
        'let attempts = 0;',
        'const existingProviders = Reflect.getMetadata("providers", AppModule) || [];',
        'Reflect.defineMetadata("providers", [',
        '  ...existingProviders,',
        '  {',
        '    provide: "CODEX_REPRO_PROVIDER",',
        '    inject: [DataSource],',
        '    useFactory: (ds) => {',
        '      attempts += 1;',
        '      seenDataSources.push(ds);',
        '      if (!ds.isInitialized) {',
        '        throw new Error("Expected DataSource to be initialized before late provider runs");',
        '      }',
        '      if (attempts === 1) {',
        '        throw new Error("Injected provider failure after TypeORM connect");',
        '      }',
        '      return { ok: true };',
        '    },',
        '  },',
        '], AppModule);',
        'const event = { httpMethod: "GET", path: "/health", headers: {}, requestContext: { identity: {} } };',
        'const context = { awsRequestId: "ctx-repro" };',
        'let firstError = null;',
        'try {',
        '  await handler(event, context);',
        '} catch (err) {',
        '  firstError = err?.message || String(err);',
        '}',
        'const firstDsInitializedAfterFailure = seenDataSources[0]?.isInitialized;',
        'const pgliteOpenAfterFailure = Boolean(PGliteInstance.instance);',
        'const response = await handler(event, context);',
        'const result = {',
        '  firstError,',
        '  firstDsInitializedAfterFailure,',
        '  pgliteOpenAfterFailure,',
        '  seenCount: seenDataSources.length,',
        '  distinctDataSources: seenDataSources[0] !== seenDataSources[1],',
        '  firstDsInitializedAfterRetry: seenDataSources[0]?.isInitialized,',
        '  secondDsInitializedAfterRetry: seenDataSources[1]?.isInitialized,',
        '  responseStatusCode: response.statusCode,',
        '  responseBody: response.body,',
        '};',
        'if (seenDataSources[1]?.isInitialized) {',
        '  await seenDataSources[1].destroy();',
        '}',
        'fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(result));',
        'process.exit(0);',
      ].join('\n');

      const result = runNodeEsm(script, {
        APP_MODULE_PATH: distAppModulePath,
        LAMBDA_PATH: distLambdaPath,
        OUT_PATH: outPath,
        DATABASE_TYPE: 'pglite',
        DATABASE_INSTALL_EXTENSIONS: 'false',
        APSO_TELEMETRY: 'off',
      });

      if (result.status !== 0) {
        throw new Error(
          `PGlite cleanup test failed (status=${result.status}): ${result.stderr || result.stdout}`,
        );
      }

      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(parsed).toEqual({
        firstError: 'Injected provider failure after TypeORM connect',
        firstDsInitializedAfterFailure: false,
        pgliteOpenAfterFailure: false,
        seenCount: 2,
        distinctDataSources: true,
        firstDsInitializedAfterRetry: false,
        secondDsInitializedAfterRetry: true,
        responseStatusCode: 200,
        responseBody: 'I am up!',
      });
    });
  });

  it('disconnects partially opened PGlite pool when startup SELECT version() fails during dataSource.initialize', () => {
    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });

    const distOrmConfigPath = path.join(repoRoot, 'dist', 'orm.config.js');
    const distLambdaPath = path.join(repoRoot, 'dist', 'lambda.js');

    withTempDir('lambda-pglite-startup-query-', (tmpDir) => {
      const outPath = path.join(tmpDir, 'result.json');
      const script = [
        'import "reflect-metadata";',
        'import fs from "node:fs";',
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'const { PGlitePool } = require("typeorm-pglite/dist/pglite-pool");',
        'const { PGliteInstance } = require("typeorm-pglite/dist/pglite-instance");',
        'const ormConfigMod = require(process.env.ORM_CONFIG_PATH);',
        'const origUseFactory = ormConfigMod.typeOrmAsyncConfig.useFactory;',
        'ormConfigMod.typeOrmAsyncConfig.useFactory = async (...args) => {',
        '  const opts = await origUseFactory(...args);',
        '  return { ...opts, retryAttempts: 1, retryDelay: 0, toRetry: () => false };',
        '};',
        'let failVersionOnce = true;',
        'let pgliteWasOpenDuringVersionQuery = false;',
        'let poolEndCalls = 0;',
        'const origQuery = PGlitePool.prototype.query;',
        'PGlitePool.prototype.query = function (sql, params, cb) {',
        '  if (failVersionOnce && typeof sql === "string" && /select\\s+version\\(\\)/i.test(sql)) {',
        '    failVersionOnce = false;',
        '    pgliteWasOpenDuringVersionQuery = Boolean(PGliteInstance.instance);',
        '    const callback = typeof params === "function" ? params : cb;',
        '    const err = new Error("Simulated SELECT version() failure");',
        '    if (callback) { callback(err, null); return Promise.resolve(); }',
        '    return Promise.reject(err);',
        '  }',
        '  return origQuery.call(this, sql, params, cb);',
        '};',
        'const origEnd = PGlitePool.prototype.end;',
        'PGlitePool.prototype.end = function (cb) {',
        '  poolEndCalls += 1;',
        '  return origEnd.call(this, cb);',
        '};',
        'const { handler } = require(process.env.LAMBDA_PATH);',
        'const event = { httpMethod: "GET", path: "/health", headers: {}, requestContext: { identity: {} } };',
        'const context = { awsRequestId: "ctx-startup-query" };',
        'let firstError = null;',
        'try {',
        '  await handler(event, context);',
        '} catch (err) {',
        '  firstError = err?.message || String(err);',
        '}',
        'const pgliteOpenAfterFailure = Boolean(PGliteInstance.instance);',
        'const poolEndCallsAfterFailure = poolEndCalls;',
        'const response = await handler(event, context);',
        'const result = {',
        '  firstError,',
        '  pgliteWasOpenDuringVersionQuery,',
        '  pgliteOpenAfterFailure,',
        '  poolEndCallsAfterFailure,',
        '  responseStatusCode: response.statusCode,',
        '  responseBody: response.body,',
        '};',
        'await PGliteInstance.close();',
        'fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(result));',
        'process.exit(0);',
      ].join('\n');

      const result = runNodeEsm(script, {
        ORM_CONFIG_PATH: distOrmConfigPath,
        LAMBDA_PATH: distLambdaPath,
        OUT_PATH: outPath,
        DATABASE_TYPE: 'pglite',
        DATABASE_INSTALL_EXTENSIONS: 'false',
        APSO_TELEMETRY: 'off',
      });

      if (result.status !== 0) {
        throw new Error(
          `PGlite startup-query cleanup test failed (status=${result.status}): ${result.stderr || result.stdout}`,
        );
      }

      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(parsed).toEqual({
        firstError: 'Simulated SELECT version() failure',
        pgliteWasOpenDuringVersionQuery: true,
        pgliteOpenAfterFailure: false,
        poolEndCallsAfterFailure: 1,
        responseStatusCode: 200,
        responseBody: 'I am up!',
      });
    });
  });

  it('does not tear down a live retried PGlite database when an earlier stalled boot settles later', () => {
    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });

    const distAppModulePath = path.join(repoRoot, 'dist', 'app.module.rest.js');
    const distLambdaPath = path.join(repoRoot, 'dist', 'lambda.js');

    withTempDir('lambda-pglite-singleton-race-', (tmpDir) => {
      const outPath = path.join(tmpDir, 'result.json');
      const script = [
        'import "reflect-metadata";',
        'import fs from "node:fs";',
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'const { DataSource } = require("typeorm");',
        'const { PGlitePool } = require("typeorm-pglite/dist/pglite-pool");',
        'const { PGliteInstance } = require("typeorm-pglite/dist/pglite-instance");',
        'let releaseStalledInit;',
        'const stalledInitGate = new Promise((resolve) => { releaseStalledInit = resolve; });',
        'let notifyVersionQueryStarted;',
        'const versionQueryStarted = new Promise((resolve) => { notifyVersionQueryStarted = resolve; });',
        'let stallFirstVersionQuery = true;',
        'const origQuery = PGlitePool.prototype.query;',
        'PGlitePool.prototype.query = function (sql, params, cb) {',
        '  if (stallFirstVersionQuery && typeof sql === "string" && /select\\s+version\\(\\)/i.test(sql)) {',
        '    stallFirstVersionQuery = false;',
        '    notifyVersionQueryStarted();',
        '    return stalledInitGate.then(() => origQuery.call(this, sql, params, cb));',
        '  }',
        '  return origQuery.call(this, sql, params, cb);',
        '};',
        'const { AppModule } = require(process.env.APP_MODULE_PATH);',
        'let siblingAttempts = 0;',
        'let liveDataSource = null;',
        'const existingProviders = Reflect.getMetadata("providers", AppModule) || [];',
        'Reflect.defineMetadata("providers", [',
        '  ...existingProviders,',
        '  {',
        '    provide: "STALLED_SIBLING_FAILURE",',
        '    useFactory: async () => {',
        '      siblingAttempts += 1;',
        '      if (siblingAttempts === 1) {',
        '        await versionQueryStarted;',
        '        throw new Error("Sibling failed while attempt 1 PGlite init stalled");',
        '      }',
        '      return { ok: true };',
        '    },',
        '  },',
        '  {',
        '    provide: "CAPTURE_LIVE_DS",',
        '    inject: [DataSource],',
        '    useFactory: (ds) => {',
        '      liveDataSource = ds;',
        '      return { captured: true };',
        '    },',
        '  },',
        '], AppModule);',
        'const { handler } = require(process.env.LAMBDA_PATH);',
        'const event = { httpMethod: "GET", path: "/health", headers: {}, requestContext: { identity: {} } };',
        'const context = { awsRequestId: "ctx-singleton-race" };',
        'let firstError = null;',
        'try {',
        '  await handler(event, context);',
        '} catch (err) {',
        '  firstError = err?.message || String(err);',
        '}',
        '// Attempt 2 starts while attempt 1 is still stalled, waits for attempt 1\'s',
        '// in-flight init + detached cleanup to finish, then opens a fresh PGlite DB.',
        'const retryPromise = handler(event, context);',
        'await new Promise((r) => setTimeout(r, 25));',
        'releaseStalledInit();',
        'const response = await retryPromise;',
        'await liveDataSource.query("CREATE TABLE codex_pglite_race (id INT, label TEXT)");',
        'await liveDataSource.query("INSERT INTO codex_pglite_race (id, label) VALUES (1, \'alive\')");',
        'const rows = await liveDataSource.query("SELECT id, label FROM codex_pglite_race");',
        'const result = {',
        '  firstError,',
        '  responseStatusCode: response.statusCode,',
        '  responseBody: response.body,',
        '  pgliteStillOpen: Boolean(PGliteInstance.instance),',
        '  liveDsStillInitialized: Boolean(liveDataSource?.isInitialized),',
        '  rows,',
        '};',
        'if (liveDataSource?.isInitialized) {',
        '  await liveDataSource.destroy();',
        '}',
        'fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(result));',
        'process.exit(0);',
      ].join('\n');

      const result = runNodeEsm(script, {
        APP_MODULE_PATH: distAppModulePath,
        LAMBDA_PATH: distLambdaPath,
        OUT_PATH: outPath,
        DATABASE_TYPE: 'pglite',
        DATABASE_INSTALL_EXTENSIONS: 'false',
        APSO_TELEMETRY: 'off',
      });

      if (result.status !== 0) {
        throw new Error(
          `PGlite singleton race test failed (status=${result.status}): ${result.stderr || result.stdout}`,
        );
      }

      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(parsed).toEqual({
        firstError: 'Sibling failed while attempt 1 PGlite init stalled',
        responseStatusCode: 200,
        responseBody: 'I am up!',
        pgliteStillOpen: true,
        liveDsStillInitialized: true,
        rows: [{ id: 1, label: 'alive' }],
      });
    });
  });

  it('does not tear down a live retried PGlite database when an earlier stalled boot triggers TypeORM internal this.destroy() on metadata failure', () => {
    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });

    const distAppModulePath = path.join(repoRoot, 'dist', 'app.module.rest.js');
    const distLambdaPath = path.join(repoRoot, 'dist', 'lambda.js');

    withTempDir('lambda-pglite-internal-destroy-', (tmpDir) => {
      const outPath = path.join(tmpDir, 'result.json');
      const script = [
        'import "reflect-metadata";',
        'import fs from "node:fs";',
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'const { DataSource } = require("typeorm");',
        'const { PGliteInstance } = require("typeorm-pglite/dist/pglite-instance");',
        'let releaseStalledMetadata;',
        'const stalledMetadataGate = new Promise((resolve) => { releaseStalledMetadata = resolve; });',
        'let notifyMetadataReached;',
        'const metadataReached = new Promise((resolve) => { notifyMetadataReached = resolve; });',
        'let stallFirstBuildMetadatas = true;',
        'let metadataErrorThrown = false;',
        'const origBuildMetadatas = DataSource.prototype.buildMetadatas;',
        'DataSource.prototype.buildMetadatas = async function (...args) {',
        '  if (stallFirstBuildMetadatas) {',
        '    stallFirstBuildMetadatas = false;',
        '    notifyMetadataReached();',
        '    await stalledMetadataGate;',
        '    metadataErrorThrown = true;',
        '    // Triggers TypeORM internal catch -> await this.destroy() inside DataSource.initialize().',
        '    throw new Error("Simulated metadata failure after connect");',
        '  }',
        '  return origBuildMetadatas.apply(this, args);',
        '};',
        'const { AppModule } = require(process.env.APP_MODULE_PATH);',
        'let siblingAttempts = 0;',
        'let liveDataSource = null;',
        'const existingProviders = Reflect.getMetadata("providers", AppModule) || [];',
        'Reflect.defineMetadata("providers", [',
        '  ...existingProviders,',
        '  {',
        '    provide: "STALLED_METADATA_SIBLING",',
        '    useFactory: async () => {',
        '      siblingAttempts += 1;',
        '      if (siblingAttempts === 1) {',
        '        await metadataReached;',
        '        throw new Error("Sibling failed while attempt 1 stalled in buildMetadatas");',
        '      }',
        '      return { ok: true };',
        '    },',
        '  },',
        '  {',
        '    provide: "CAPTURE_LIVE_DS_METADATA",',
        '    inject: [DataSource],',
        '    useFactory: (ds) => {',
        '      liveDataSource = ds;',
        '      return { captured: true };',
        '    },',
        '  },',
        '], AppModule);',
        'const { handler } = require(process.env.LAMBDA_PATH);',
        'const event = { httpMethod: "GET", path: "/health", headers: {}, requestContext: { identity: {} } };',
        'const context = { awsRequestId: "ctx-internal-destroy" };',
        'let firstError = null;',
        'try {',
        '  await handler(event, context);',
        '} catch (err) {',
        '  firstError = err?.message || String(err);',
        '}',
        '// Attempt 2 starts while attempt 1 is stalled in buildMetadatas, waits for',
        '// attempt 1\'s metadata failure + TypeORM internal this.destroy() to finish,',
        '// then opens a clean PGlite DB and creates a table.',
        'const retryPromise = handler(event, context);',
        'await new Promise((r) => setTimeout(r, 25));',
        'releaseStalledMetadata();',
        'const response = await retryPromise;',
        'await liveDataSource.query("CREATE TABLE codex_internal_destroy (id INT, label TEXT)");',
        'await liveDataSource.query("INSERT INTO codex_internal_destroy (id, label) VALUES (42, \'intact\')");',
        'const rows = await liveDataSource.query("SELECT id, label FROM codex_internal_destroy");',
        'const result = {',
        '  firstError,',
        '  metadataErrorThrown,',
        '  responseStatusCode: response.statusCode,',
        '  responseBody: response.body,',
        '  pgliteStillOpen: Boolean(PGliteInstance.instance),',
        '  liveDsStillInitialized: Boolean(liveDataSource?.isInitialized),',
        '  rows,',
        '};',
        'if (liveDataSource?.isInitialized) {',
        '  await liveDataSource.destroy();',
        '}',
        'fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(result));',
        'process.exit(0);',
      ].join('\n');

      const result = runNodeEsm(script, {
        APP_MODULE_PATH: distAppModulePath,
        LAMBDA_PATH: distLambdaPath,
        OUT_PATH: outPath,
        DATABASE_TYPE: 'pglite',
        DATABASE_INSTALL_EXTENSIONS: 'false',
        APSO_TELEMETRY: 'off',
      });

      if (result.status !== 0) {
        throw new Error(
          `PGlite internal-destroy test failed (status=${result.status}): ${result.stderr || result.stdout}`,
        );
      }

      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(parsed).toEqual({
        firstError: 'Sibling failed while attempt 1 stalled in buildMetadatas',
        metadataErrorThrown: true,
        responseStatusCode: 200,
        responseBody: 'I am up!',
        pgliteStillOpen: true,
        liveDsStillInitialized: true,
        rows: [{ id: 42, label: 'intact' }],
      });
    });
  });

  it('waits for an in-flight PGlite close to finish before starting a retry initialization', () => {
    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });

    const distAppModulePath = path.join(repoRoot, 'dist', 'app.module.rest.js');
    const distLambdaPath = path.join(repoRoot, 'dist', 'lambda.js');

    withTempDir('lambda-pglite-close-overlap-', (tmpDir) => {
      const outPath = path.join(tmpDir, 'result.json');
      const script = [
        'import "reflect-metadata";',
        'import fs from "node:fs";',
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'const { DataSource } = require("typeorm");',
        'const { PGlitePool } = require("typeorm-pglite/dist/pglite-pool");',
        'const { PGliteInstance } = require("typeorm-pglite/dist/pglite-instance");',
        'const events = [];',
        'let releaseStalledVersion;',
        'const stalledVersionGate = new Promise((resolve) => { releaseStalledVersion = resolve; });',
        'let notifyVersionReached;',
        'const versionReached = new Promise((resolve) => { notifyVersionReached = resolve; });',
        'let releaseClose;',
        'const closeGate = new Promise((resolve) => { releaseClose = resolve; });',
        'let notifyCloseStarted;',
        'const closeStarted = new Promise((resolve) => { notifyCloseStarted = resolve; });',
        'let stallFirstVersion = true;',
        'let stallFirstClose = true;',
        'const origQuery = PGlitePool.prototype.query;',
        'PGlitePool.prototype.query = function (sql, params, cb) {',
        '  if (stallFirstVersion && typeof sql === "string" && /select\\s+version\\(\\)/i.test(sql)) {',
        '    stallFirstVersion = false;',
        '    notifyVersionReached();',
        '    return stalledVersionGate.then(() => origQuery.call(this, sql, params, cb));',
        '  }',
        '  return origQuery.call(this, sql, params, cb);',
        '};',
        'const origClose = PGliteInstance.close.bind(PGliteInstance);',
        'PGliteInstance.close = async () => {',
        '  if (stallFirstClose) {',
        '    stallFirstClose = false;',
        '    events.push("close:start");',
        '    notifyCloseStarted();',
        '    await closeGate;',
        '    const res = await origClose();',
        '    events.push("close:end");',
        '    return res;',
        '  }',
        '  return origClose();',
        '};',
        'const { AppModule } = require(process.env.APP_MODULE_PATH);',
        'let siblingAttempts = 0;',
        'let liveDataSource = null;',
        'const existingProviders = Reflect.getMetadata("providers", AppModule) || [];',
        'Reflect.defineMetadata("providers", [',
        '  ...existingProviders,',
        '  {',
        '    provide: "OVERLAP_SIBLING_FAILURE",',
        '    useFactory: async () => {',
        '      siblingAttempts += 1;',
        '      if (siblingAttempts === 1) {',
        '        await versionReached;',
        '        throw new Error("Sibling failed while attempt 1 stalled");',
        '      }',
        '      return { ok: true };',
        '    },',
        '  },',
        '  {',
        '    provide: "CAPTURE_OVERLAP_LIVE_DS",',
        '    inject: [DataSource],',
        '    useFactory: (ds) => {',
        '      liveDataSource = ds;',
        '      events.push("attempt2:live");',
        '      return { captured: true };',
        '    },',
        '  },',
        '], AppModule);',
        'const { handler } = require(process.env.LAMBDA_PATH);',
        'const event = { httpMethod: "GET", path: "/health", headers: {}, requestContext: { identity: {} } };',
        'const context = { awsRequestId: "ctx-close-overlap" };',
        'let firstError = null;',
        'try {',
        '  await handler(event, context);',
        '} catch (err) {',
        '  firstError = err?.message || String(err);',
        '}',
        '// Release attempt 1 before attempt 2 starts so detached cleanup begins PGliteInstance.close().',
        'releaseStalledVersion();',
        'await closeStarted;',
        '// Start attempt 2 while attempt 1\'s close() is still in flight.',
        'let retrySettledBeforeCloseReleased = false;',
        'const retryPromise = handler(event, context).then((res) => {',
        '  if (!events.includes("close:end")) {',
        '    retrySettledBeforeCloseReleased = true;',
        '  }',
        '  return res;',
        '});',
        'await new Promise((r) => setTimeout(r, 30));',
        '// Now let attempt 1\'s close() finish; attempt 2 should then open a fresh PGlite instance.',
        'releaseClose();',
        'const response = await retryPromise;',
        'await liveDataSource.query("CREATE TABLE codex_close_overlap (id INT, label TEXT)");',
        'await liveDataSource.query("INSERT INTO codex_close_overlap (id, label) VALUES (7, \'serialized\')");',
        'const rows = await liveDataSource.query("SELECT id, label FROM codex_close_overlap");',
        'const result = {',
        '  firstError,',
        '  events,',
        '  retrySettledBeforeCloseReleased,',
        '  responseStatusCode: response.statusCode,',
        '  responseBody: response.body,',
        '  pgliteStillOpen: Boolean(PGliteInstance.instance),',
        '  liveDsStillInitialized: Boolean(liveDataSource?.isInitialized),',
        '  rows,',
        '};',
        'if (liveDataSource?.isInitialized) {',
        '  await liveDataSource.destroy();',
        '}',
        'fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(result));',
        'process.exit(0);',
      ].join('\n');

      const result = runNodeEsm(script, {
        APP_MODULE_PATH: distAppModulePath,
        LAMBDA_PATH: distLambdaPath,
        OUT_PATH: outPath,
        DATABASE_TYPE: 'pglite',
        DATABASE_INSTALL_EXTENSIONS: 'false',
        APSO_TELEMETRY: 'off',
      });

      if (result.status !== 0) {
        throw new Error(
          `PGlite close-overlap test failed (status=${result.status}): ${result.stderr || result.stdout}`,
        );
      }

      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(parsed).toEqual({
        firstError: 'Sibling failed while attempt 1 stalled',
        events: ['close:start', 'close:end', 'attempt2:live'],
        retrySettledBeforeCloseReleased: false,
        responseStatusCode: 200,
        responseBody: 'I am up!',
        pgliteStillOpen: true,
        liveDsStillInitialized: true,
        rows: [{ id: 7, label: 'serialized' }],
      });
    });
  });

  it('registers PGlite retry ownership synchronously before a next-microtask detached cleanup can close it', () => {
    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });

    const distAppModulePath = path.join(repoRoot, 'dist', 'app.module.rest.js');
    const distOrmConfigPath = path.join(repoRoot, 'dist', 'orm.config.js');
    const distLambdaPath = path.join(repoRoot, 'dist', 'lambda.js');

    withTempDir('lambda-pglite-microtask-turn-', (tmpDir) => {
      const outPath = path.join(tmpDir, 'result.json');
      const script = [
        'import "reflect-metadata";',
        'import fs from "node:fs";',
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'const { DataSource } = require("typeorm");',
        'const { PGliteInstance } = require("typeorm-pglite/dist/pglite-instance");',
        'let releaseStalledMetadata;',
        'const stalledMetadataGate = new Promise((resolve) => { releaseStalledMetadata = resolve; });',
        'let notifyMetadataReached;',
        'const metadataReached = new Promise((resolve) => { notifyMetadataReached = resolve; });',
        'let stallFirstBuildMetadatas = true;',
        'const origBuildMetadatas = DataSource.prototype.buildMetadatas;',
        'DataSource.prototype.buildMetadatas = async function (...args) {',
        '  if (stallFirstBuildMetadatas) {',
        '    stallFirstBuildMetadatas = false;',
        '    notifyMetadataReached();',
        '    await stalledMetadataGate;',
        '  }',
        '  return origBuildMetadatas.apply(this, args);',
        '};',
        'let closeCallsAfterAttempt2Live = 0;',
        'let attempt2Live = false;',
        'let tearingDownAtEnd = false;',
        'const origClose = PGliteInstance.close.bind(PGliteInstance);',
        'PGliteInstance.close = async () => {',
        '  if (attempt2Live && !tearingDownAtEnd) {',
        '    closeCallsAfterAttempt2Live += 1;',
        '  }',
        '  return origClose();',
        '};',
        'const ormConfigMod = require(process.env.ORM_CONFIG_PATH);',
        'const origDataSourceFactory = ormConfigMod.typeOrmAsyncConfig.dataSourceFactory;',
        'let factoryCalls = 0;',
        'ormConfigMod.typeOrmAsyncConfig.dataSourceFactory = (options) => {',
        '  factoryCalls += 1;',
        '  if (factoryCalls === 2) {',
        '    // Queue attempt 1\'s detached cleanup on the very next microtask in the',
        '    // exact same synchronous turn that attempt 2 calls initializeTrackedDataSource.',
        '    releaseStalledMetadata();',
        '  }',
        '  return origDataSourceFactory(options);',
        '};',
        'const { AppModule } = require(process.env.APP_MODULE_PATH);',
        'let siblingAttempts = 0;',
        'let liveDataSource = null;',
        'const existingProviders = Reflect.getMetadata("providers", AppModule) || [];',
        'Reflect.defineMetadata("providers", [',
        '  ...existingProviders,',
        '  {',
        '    provide: "MICROTASK_SIBLING_FAILURE",',
        '    useFactory: async () => {',
        '      siblingAttempts += 1;',
        '      if (siblingAttempts === 1) {',
        '        await metadataReached;',
        '        throw new Error("Sibling failed before microtask handoff");',
        '      }',
        '      return { ok: true };',
        '    },',
        '  },',
        '  {',
        '    provide: "CAPTURE_MICROTASK_LIVE_DS",',
        '    inject: [DataSource],',
        '    useFactory: (ds) => {',
        '      liveDataSource = ds;',
        '      attempt2Live = true;',
        '      return { captured: true };',
        '    },',
        '  },',
        '], AppModule);',
        'const { handler } = require(process.env.LAMBDA_PATH);',
        'const event = { httpMethod: "GET", path: "/health", headers: {}, requestContext: { identity: {} } };',
        'const context = { awsRequestId: "ctx-microtask-turn" };',
        'let firstError = null;',
        'try {',
        '  await handler(event, context);',
        '} catch (err) {',
        '  firstError = err?.message || String(err);',
        '}',
        'const response = await handler(event, context);',
        'await new Promise((r) => setTimeout(r, 40));',
        'await liveDataSource.query("CREATE TABLE codex_microtask_race (id INT, label TEXT)");',
        'await liveDataSource.query("INSERT INTO codex_microtask_race (id, label) VALUES (99, \'zero-yield\')");',
        'const rows = await liveDataSource.query("SELECT id, label FROM codex_microtask_race");',
        'tearingDownAtEnd = true;',
        'const result = {',
        '  firstError,',
        '  closeCallsAfterAttempt2Live,',
        '  responseStatusCode: response.statusCode,',
        '  responseBody: response.body,',
        '  pgliteStillOpen: Boolean(PGliteInstance.instance),',
        '  liveDsStillInitialized: Boolean(liveDataSource?.isInitialized),',
        '  rows,',
        '};',
        'if (liveDataSource?.isInitialized) {',
        '  await liveDataSource.destroy();',
        '}',
        'fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(result));',
        'process.exit(0);',
      ].join('\n');

      const result = runNodeEsm(script, {
        APP_MODULE_PATH: distAppModulePath,
        ORM_CONFIG_PATH: distOrmConfigPath,
        LAMBDA_PATH: distLambdaPath,
        OUT_PATH: outPath,
        DATABASE_TYPE: 'pglite',
        DATABASE_INSTALL_EXTENSIONS: 'false',
        APSO_TELEMETRY: 'off',
      });

      if (result.status !== 0) {
        throw new Error(
          `PGlite microtask-turn test failed (status=${result.status}): ${result.stderr || result.stdout}`,
        );
      }

      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(parsed).toEqual({
        firstError: 'Sibling failed before microtask handoff',
        closeCallsAfterAttempt2Live: 0,
        responseStatusCode: 200,
        responseBody: 'I am up!',
        pgliteStillOpen: true,
        liveDsStillInitialized: true,
        rows: [{ id: 99, label: 'zero-yield' }],
      });
    });
  });

  it('serializes retry PGlite initialization behind an aborted attempt stalled in PGlite.create()', () => {
    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });

    const distAppModulePath = path.join(repoRoot, 'dist', 'app.module.rest.js');
    const distLambdaPath = path.join(repoRoot, 'dist', 'lambda.js');

    withTempDir('lambda-pglite-create-mutex-', (tmpDir) => {
      const outPath = path.join(tmpDir, 'result.json');
      const script = [
        'import "reflect-metadata";',
        'import fs from "node:fs";',
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'const { DataSource } = require("typeorm");',
        'const { PGlite } = require("@electric-sql/pglite");',
        'const { PGliteInstance } = require("typeorm-pglite/dist/pglite-instance");',
        'const events = [];',
        'let releaseFirstCreate;',
        'const firstCreateGate = new Promise((resolve) => { releaseFirstCreate = resolve; });',
        'let notifyFirstCreateStarted;',
        'const firstCreateStarted = new Promise((resolve) => { notifyFirstCreateStarted = resolve; });',
        'let createCalls = 0;',
        'let inOrigCreate = false;',
        'const origCreate = PGlite.create.bind(PGlite);',
        'PGlite.create = async (...args) => {',
        '  if (inOrigCreate) {',
        '    return origCreate(...args);',
        '  }',
        '  createCalls += 1;',
        '  const callNum = createCalls;',
        '  events.push(`attempt${callNum}:create:start`);',
        '  if (callNum === 1) {',
        '    notifyFirstCreateStarted();',
        '    await firstCreateGate;',
        '    inOrigCreate = true;',
        '    try {',
        '      const inst = await origCreate(...args);',
        '      events.push("attempt1:create:end");',
        '      return inst;',
        '    } finally {',
        '      inOrigCreate = false;',
        '    }',
        '  }',
        '  inOrigCreate = true;',
        '  try {',
        '    return await origCreate(...args);',
        '  } finally {',
        '    inOrigCreate = false;',
        '  }',
        '};',
        'const origClose = PGliteInstance.close.bind(PGliteInstance);',
        'let closeCalls = 0;',
        'PGliteInstance.close = async () => {',
        '  closeCalls += 1;',
        '  const res = await origClose();',
        '  if (closeCalls === 1) {',
        '    events.push("attempt1:closed");',
        '  }',
        '  return res;',
        '};',
        'const { AppModule } = require(process.env.APP_MODULE_PATH);',
        'let siblingAttempts = 0;',
        'let liveDataSource = null;',
        'const existingProviders = Reflect.getMetadata("providers", AppModule) || [];',
        'Reflect.defineMetadata("providers", [',
        '  ...existingProviders,',
        '  {',
        '    provide: "PGLITE_CREATE_SIBLING_FAILURE",',
        '    useFactory: async () => {',
        '      siblingAttempts += 1;',
        '      if (siblingAttempts === 1) {',
        '        await firstCreateStarted;',
        '        throw new Error("Sibling failed while PGlite.create() was stalled");',
        '      }',
        '      return { ok: true };',
        '    },',
        '  },',
        '  {',
        '    provide: "CAPTURE_CREATE_MUTEX_LIVE_DS",',
        '    inject: [DataSource],',
        '    useFactory: (ds) => {',
        '      liveDataSource = ds;',
        '      events.push("attempt2:live");',
        '      return { captured: true };',
        '    },',
        '  },',
        '], AppModule);',
        'const { handler } = require(process.env.LAMBDA_PATH);',
        'const event = { httpMethod: "GET", path: "/health", headers: {}, requestContext: { identity: {} } };',
        'const context = { awsRequestId: "ctx-create-mutex" };',
        'let firstError = null;',
        'try {',
        '  await handler(event, context);',
        '} catch (err) {',
        '  firstError = err?.message || String(err);',
        '  events.push("attempt1:rejected");',
        '}',
        '// Start attempt 2 while attempt 1\'s PGlite.create() is still stalled.',
        'const retryPromise = handler(event, context);',
        'await new Promise((r) => setTimeout(r, 30));',
        'const createCallsBeforeRelease = createCalls;',
        '// Release attempt 1\'s PGlite.create(); attempt 1 finishes & cleans up before attempt 2 creates its PGlite instance.',
        'releaseFirstCreate();',
        'const response = await retryPromise;',
        'await liveDataSource.query("CREATE TABLE codex_pglite_create_race (id INT, label TEXT)");',
        'await liveDataSource.query("INSERT INTO codex_pglite_create_race (id, label) VALUES (123, \'uncontested\')");',
        'const rows = await liveDataSource.query("SELECT id, label FROM codex_pglite_create_race");',
        'const result = {',
        '  firstError,',
        '  createCallsBeforeRelease,',
        '  events,',
        '  responseStatusCode: response.statusCode,',
        '  responseBody: response.body,',
        '  pgliteStillOpen: Boolean(PGliteInstance.instance),',
        '  liveDsStillInitialized: Boolean(liveDataSource?.isInitialized),',
        '  rows,',
        '};',
        'if (liveDataSource?.isInitialized) {',
        '  await liveDataSource.destroy();',
        '}',
        'fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(result));',
        'process.exit(0);',
      ].join('\n');

      const result = runNodeEsm(script, {
        APP_MODULE_PATH: distAppModulePath,
        LAMBDA_PATH: distLambdaPath,
        OUT_PATH: outPath,
        DATABASE_TYPE: 'pglite',
        DATABASE_INSTALL_EXTENSIONS: 'false',
        APSO_TELEMETRY: 'off',
      });

      if (result.status !== 0) {
        throw new Error(
          `PGlite create-mutex test failed (status=${result.status}): ${result.stderr || result.stdout}`,
        );
      }

      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      expect(parsed).toEqual({
        firstError: 'Sibling failed while PGlite.create() was stalled',
        createCallsBeforeRelease: 1,
        events: [
          'attempt1:create:start',
          'attempt1:rejected',
          'attempt1:create:end',
          'attempt1:closed',
          'attempt2:create:start',
          'attempt2:live',
        ],
        responseStatusCode: 200,
        responseBody: 'I am up!',
        pgliteStillOpen: true,
        liveDsStillInitialized: true,
        rows: [{ id: 123, label: 'uncontested' }],
      });
    });
  });
});
