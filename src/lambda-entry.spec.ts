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
});
