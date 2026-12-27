/**
 * Upgrade E2E (#56): the template installs and runs on NestJS 11, Apollo
 * Server 5 and the OpenTelemetry 2 line.
 */
process.env.DATABASE_TYPE = 'pglite';
process.env.DATABASE_SYNC = 'true';

import { ChildProcess, spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as request from 'supertest';
import { Repository } from 'typeorm';
import { useTempApsorc } from './fixtures/apsorc';

const root = path.resolve(__dirname, '..');
const LONG_TIMEOUT_MS = 600000;

// sha256 of src/app.module.graphql.ts without its import statements, taken
// from 54e9803 before #56. The upgrade may change only the imports.
const GRAPHQL_MODULE_BODY_SHA256 =
  '9e28f7300abda344ae4641208310c8bf9733641d7cb03f8d403f3179229871c8';

interface Lockfile {
  packages: Record<string, { version?: string }>;
}

function run(command: string, args: string[], cwd = root) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8')) as T;
}

function lockedVersion(lock: Lockfile, pkg: string): string {
  return lock.packages[`node_modules/${pkg}`]?.version ?? '';
}

function stripImports(source: string): string {
  return source
    .replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];?[ \t]*\r?\n/gm, '')
    .replace(/^import\s+['"][^'"]+['"];?[ \t]*\r?\n/gm, '');
}

function gql(app: INestApplication, query: string) {
  return request(app.getHttpServer()).post('/graphql').send({ query });
}

function httpGet(port: number, urlPath: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
  });
}

async function waitForHealth(port: number, child: ChildProcess, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`node dist/main.js exited with code ${child.exitCode}`);
    }
    try {
      return await httpGet(port, '/health');
    } catch (error) {
      lastError = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`/health did not answer in ${timeoutMs} ms: ${lastError}`);
}

describe('Upgrade install (e2e)', () => {
  it('[56.1] installs NestJS 11, Apollo Server 5 and OpenTelemetry 2 without peer conflicts', () => {
    const ci = run('npm', ['ci', '--dry-run', '--ignore-scripts']);
    expect(ci.status).toBe(0);
    expect(ci.output).not.toContain('ERESOLVE');

    const npmrc = path.join(root, '.npmrc');
    const npmrcText = fs.existsSync(npmrc) ? fs.readFileSync(npmrc, 'utf8') : '';
    expect(npmrcText).not.toMatch(/^\s*(?:legacy-peer-deps|force)(?:\s*=|\s|$)/m);

    const lock = readJson<Lockfile>('package-lock.json');
    expect(lockedVersion(lock, '@nestjs/core')).toMatch(/^11\.\d+\.\d+$/);
    expect(lockedVersion(lock, '@apollo/server')).toMatch(/^5\.\d+\.\d+$/);
    expect(lockedVersion(lock, '@opentelemetry/sdk-node')).toMatch(/^0\.223\.\d+$/);

    const pkg = readJson<{ dependencies: Record<string, string> }>('package.json');
    expect(pkg.dependencies['@as-integrations/express5']).toBe('^1.1.2');
  });

  it('[56.10] runs lint, type check, build, test and test:e2e on Node 22.x and 24.x in CI', () => {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
    expect(workflow).toMatch(/^name: CI\/CD$/m);
    expect(workflow).toMatch(/node-version: \[22\.x, 24\.x\]/);
    const runs = workflow
      .split(/\r?\n/)
      .filter((line) => /^\s*run: /.test(line))
      .map((line) => line.replace(/^\s*run: /, '').trim());
    expect(runs).toEqual(
      expect.arrayContaining([
        'npm run lint',
        'npm run build',
        'npm run test',
        'npm run test:e2e',
      ]),
    );
    expect(workflow).toContain('./node_modules/.bin/tsc --noEmit');
    expect(workflow).not.toContain('continue-on-error');
  });
});

describe('REST app on NestJS 11 (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const { configureNestApp } = await import('../src/config/nest-app.config');
    const { NoteRestAppModule } = await import('./fixtures/note-rest/note-rest-app.module');
    const { NoteRest } = await import('./fixtures/note-rest/NoteRest.entity');
    const moduleFixture = await Test.createTestingModule({
      imports: [NoteRestAppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await configureNestApp(app);
    await app.init();
    const repo = app.get<Repository<InstanceType<typeof NoteRest>>>(getRepositoryToken(NoteRest));
    await repo.save([{ title: 'First' }, { title: 'Second' }, { title: 'Third' }]);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('[56.4] serves REST requests after the upgrade to NestJS 11', async () => {
    const server = app.getHttpServer();

    const single = await request(server).get('/notes?filter=title||$eq||First');
    expect(single.status).toBe(200);
    expect(single.body.data.map((row: { title: string }) => row.title)).toEqual(['First']);

    const repeated = await request(server).get(
      '/notes?filter=title||$ne||First&filter=title||$ne||Second',
    );
    expect(repeated.status).toBe(200);
    expect(repeated.body.data.map((row: { title: string }) => row.title)).toEqual(['Third']);

    const health = await request(server).get('/health');
    expect(health.status).toBe(200);
    expect(health.text).toBe('I am up!');

    const docs = await request(server).get('/_docs-json');
    expect(docs.status).toBe(200);
    expect(typeof docs.body.openapi).toBe('string');
  });
});

describe('GraphQL app on Apollo Server 5 (e2e)', () => {
  let app: INestApplication;
  let noteApp: INestApplication;
  const apsorc = useTempApsorc({ version: 2, apiType: 'graphql', entities: [], relationships: [] });

  beforeAll(async () => {
    apsorc.install();
    const { loadAppModule } = await import('../src/app-module.loader');
    const { configureNestApp } = await import('../src/config/nest-app.config');
    const moduleFixture = await Test.createTestingModule({
      imports: [loadAppModule()],
    }).compile();
    app = moduleFixture.createNestApplication();
    await configureNestApp(app);
    await app.init();

    const { NoteAppModule } = await import('./fixtures/note/note-app.module');
    const noteFixture = await Test.createTestingModule({
      imports: [NoteAppModule],
    }).compile();
    noteApp = noteFixture.createNestApplication();
    await configureNestApp(noteApp);
    await noteApp.init();
  });

  afterAll(async () => {
    await app?.close();
    await noteApp?.close();
    apsorc.remove();
  });

  it('[56.5] boots the GraphQL app module with Apollo Server 5', async () => {
    const health = await gql(app, '{ health }');
    expect(health.status).toBe(200);
    expect(health.body.errors).toBeUndefined();
    expect(health.body.data.health).toBe('ok');

    const created = await gql(
      noteApp,
      'mutation { createOneNote(input: { note: { title: "Upgrade 56" } }) { id title } }',
    );
    expect(created.body.errors).toBeUndefined();
    expect(created.body.data.createOneNote.title).toBe('Upgrade 56');

    const listed = await gql(noteApp, '{ notes { edges { node { title } } } }');
    expect(listed.body.errors).toBeUndefined();
    expect(listed.body.data.notes.edges.map((e: { node: { title: string } }) => e.node.title)).toContain(
      'Upgrade 56',
    );

    const source = fs.readFileSync(path.join(root, 'src/app.module.graphql.ts'), 'utf8');
    const body = createHash('sha256').update(stripImports(source)).digest('hex');
    expect(body).toBe(GRAPHQL_MODULE_BODY_SHA256);
  });
});

describe('Production-only install (e2e)', () => {
  it(
    '[56.11] starts the built service from a production-only install',
    async () => {
      if (!fs.existsSync(path.join(root, 'dist/main.js'))) {
        const build = run('npm', ['run', 'build']);
        expect(build.status).toBe(0);
      }
      expect(fs.existsSync(path.join(root, 'dist/main.js'))).toBe(true);

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apso-prod-only-'));
      let child: ChildProcess | undefined;
      try {
        fs.cpSync(path.join(root, 'dist'), path.join(dir, 'dist'), { recursive: true });
        fs.copyFileSync(path.join(root, 'package.json'), path.join(dir, 'package.json'));
        fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(dir, 'package-lock.json'));

        const ci = run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
        expect(ci.status).toBe(0);

        const port = 30000 + Math.floor(Math.random() * 20000);
        let log = '';
        child = spawn(process.execPath, ['dist/main.js'], {
          cwd: dir,
          env: {
            PATH: process.env.PATH ?? '',
            HOME: process.env.HOME ?? dir,
            DATABASE_TYPE: 'pglite',
            DATABASE_SYNC: 'true',
            APP_PORT: String(port),
            OTEL_ENABLED: 'false',
          },
        });
        child.stdout?.on('data', (chunk) => (log += String(chunk)));
        child.stderr?.on('data', (chunk) => (log += String(chunk)));

        let health: { status: number; text: string };
        try {
          health = await waitForHealth(port, child, 60000);
        } catch (error) {
          throw new Error(`${String(error)}\n${log}`);
        }
        expect(health.status).toBe(200);
        expect(health.text).toBe('I am up!');
        expect(log).not.toContain('Cannot find module');
      } finally {
        if (child && child.exitCode === null) {
          const exited = new Promise((resolve) => child?.once('exit', resolve));
          child.kill('SIGKILL');
          await exited;
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    LONG_TIMEOUT_MS,
  );
});
