/**
 * Storage E2E (#85): the published CLI generates services from this template,
 * with and without a storage bucket. The built signer of a generated service
 * signs the token that the local contract check accepts.
 *
 * Needs network access to npm. Set APSO_CLI_PACKAGE to test a different CLI.
 * A tarball needs an absolute path.
 */
import { ChildProcess, spawn, spawnSync } from 'child_process';
import { generateKeyPairSync, randomBytes } from 'crypto';
import * as fs from 'fs';
import { AddressInfo, createServer } from 'net';
import * as os from 'os';
import * as path from 'path';
import { decodeJwt } from 'jose';
import * as request from 'supertest';
import { startStorageContract, StorageContract } from './fixtures/storage-contract';

const root = path.resolve(__dirname, '..');
const LONG_TIMEOUT_MS = 600000;
const HEALTH_TIMEOUT_MS = 60000;
const CLI_PACKAGE = process.env.APSO_CLI_PACKAGE || '@apso/cli@2.2.1';
const SIGNER_SOURCE = 'src/extensions/storage/storage-token.ts';
const SIGNER_BUILT = 'dist/extensions/storage/storage-token.js';
const STORAGE = { buckets: [{ name: 'documents', public: false, versioning: true }] };

interface Schema {
  storage?: typeof STORAGE;
  entities: { name: string; fields: { name: string; type: string }[] }[];
  [key: string]: unknown;
}

interface CommandResult {
  status: number | null;
  output: string;
}

const signingKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privateKeyPem = signingKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const privateKeyBody = signingKeys.privateKey
  .export({ type: 'pkcs8', format: 'der' })
  .toString('base64');

const deploymentEnv = {
  SERVICE_ID: '10',
  APSO_SERVICE_ID: 'stack-abc123',
  APSO_ENVIRONMENT: 'staging',
  APSO_STORAGE_SIGNING_KEY: privateKeyPem,
};
const providerEnv = {
  R2_ACCESS_KEY_ID: `r2-id-${randomBytes(16).toString('hex')}`,
  R2_SECRET_ACCESS_KEY: `r2-secret-${randomBytes(32).toString('hex')}`,
};

let workDir: string;
let storageDir: string;
let plainDir: string;
let regeneratedDir: string;
let contract: StorageContract;
const results: Record<string, CommandResult> = {};

/** A small environment, so a variable of the test machine cannot change a result. */
function baseEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? workDir,
    TMPDIR: os.tmpdir(),
  };
}

function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): CommandResult {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...baseEnv(), ...env },
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

function generate(dir: string, env: NodeJS.ProcessEnv = {}): CommandResult {
  const apso = path.join(workDir, 'cli/node_modules/.bin/apso');
  // A separate home keeps the login of the developer out of the test.
  const cliEnv = { HOME: path.join(workDir, 'home'), APSO_TELEMETRY: 'off' };
  return run(apso, ['generate'], dir, { ...cliEnv, ...env });
}

function build(dir: string, env: NodeJS.ProcessEnv = {}): CommandResult {
  return run('npm', ['run', 'build'], dir, env);
}

function expectSuccess(result: CommandResult, label: string): void {
  if (result.status !== 0) {
    throw new Error(`${label} exited with status ${result.status}:\n${result.output}`);
  }
}

function readSchema(dir: string): Schema {
  return JSON.parse(fs.readFileSync(path.join(dir, '.apsorc'), 'utf8')) as Schema;
}

function writeSchema(dir: string, schema: Schema): void {
  fs.writeFileSync(path.join(dir, '.apsorc'), `${JSON.stringify(schema, null, 2)}\n`);
}

function copyTemplate(name: string, storage?: typeof STORAGE): string {
  const dir = path.join(workDir, name);
  const listed = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8' },
  );
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  for (const file of listed.stdout.split('\0').filter(Boolean)) {
    const source = path.join(root, file);
    if (!fs.existsSync(source)) continue;
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(source, path.join(dir, file));
  }
  const schema = readSchema(dir);
  schema.entities = [{ name: 'Note', fields: [{ name: 'title', type: 'text' }] }];
  if (storage) schema.storage = storage;
  writeSchema(dir, schema);
  return dir;
}

function filesBelow(target: string): string[] {
  if (!fs.existsSync(target)) return [];
  if (!fs.statSync(target).isDirectory()) return [target];
  return fs.readdirSync(target).flatMap((name) => filesBelow(path.join(target, name)));
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function withService(
  dir: string,
  env: NodeJS.ProcessEnv,
  check: (url: string) => Promise<void>,
): Promise<void> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let log = '';
  const child: ChildProcess = spawn(process.execPath, ['dist/main.js'], {
    cwd: dir,
    env: {
      ...baseEnv(),
      DATABASE_TYPE: 'pglite',
      DATABASE_SYNC: 'true',
      APP_PORT: String(port),
      OTEL_ENABLED: 'false',
      ...env,
    },
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.stdout?.on('data', (chunk) => (log += String(chunk)));
  child.stderr?.on('data', (chunk) => (log += String(chunk)));
  try {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    let health: request.Response | undefined;
    while (!health) {
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`/health did not answer (exit code ${child.exitCode}):\n${log}`);
      }
      health = await request(url)
        .get('/health')
        .catch(() => undefined);
      if (!health) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(health.status).toBe(200);
    expect(health.text).toBe('I am up!');
    await check(url);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
}

/** Signs in a child process, as the code of the generated service does. */
function signWithBuiltService(dir: string, subject: string, tenantId: string): string {
  const script = `
    const [, signer, subject, tenantId] = process.argv;
    require(signer).createStorageToken({ subject, tenantId })
      .then((token) => process.stdout.write(token));
  `;
  const signer = path.join(dir, SIGNER_BUILT);
  const result = run(process.execPath, ['-e', script, signer, subject, tenantId], dir, deploymentEnv);
  expectSuccess(result, 'built signer');
  return result.output;
}

function download(tenant: string, token: string) {
  const url = new URL(contract.downloadUrl(tenant));
  return request(url.origin).get(url.pathname).set('Authorization', `ApsoApplication ${token}`);
}

describe('Storage access from a generated service (e2e)', () => {
  beforeAll(async () => {
    // The real path keeps module resolution equal through the node_modules links.
    workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apso-storage-')));
    contract = await startStorageContract({
      publicKey: signingKeys.publicKey,
      tenant: 'tenant-a',
      bytes: Buffer.from('test'),
    });

    fs.mkdirSync(path.join(workDir, 'home'));
    fs.mkdirSync(path.join(workDir, 'cli'));
    const quiet = ['--no-audit', '--no-fund'];
    const cliInstall = ['install', '--prefix', path.join(workDir, 'cli'), '--no-save'];
    expectSuccess(
      run('npm', [...cliInstall, '--no-package-lock', ...quiet, CLI_PACKAGE], workDir),
      `npm install ${CLI_PACKAGE}`,
    );

    storageDir = copyTemplate('with-storage', STORAGE);
    plainDir = copyTemplate('without-storage');
    regeneratedDir = copyTemplate('regenerated', STORAGE);

    const secrets = { ...deploymentEnv, ...providerEnv };
    results.storageGenerate = generate(storageDir, secrets);
    results.plainGenerate = generate(plainDir);
    expectSuccess(generate(regeneratedDir), 'first apso generate');

    // One install serves the three directories only if their dependencies are equal.
    const [manifest, ...others] = [storageDir, plainDir, regeneratedDir].map((dir) =>
      fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
    );
    for (const other of others) expect(other).toBe(manifest);
    results.install = run('npm', ['install', ...quiet], storageDir);
    for (const dir of [plainDir, regeneratedDir]) {
      fs.symlinkSync(path.join(storageDir, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    }

    results.storageBuild = build(storageDir, secrets);
    expectSuccess(build(regeneratedDir), 'first npm run build');
  }, LONG_TIMEOUT_MS);

  afterEach(() => contract?.setClock());

  afterAll(async () => {
    await contract?.close();
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  });

  it(
    '[85.1] generates and starts a service with a declared storage bucket',
    async () => {
      expectSuccess(results.storageGenerate, 'apso generate');
      expectSuccess(results.install, 'npm install');
      expectSuccess(results.storageBuild, 'npm run build');
      expect(readSchema(storageDir).storage).toEqual(STORAGE);

      await withService(storageDir, deploymentEnv, async (url) => {
        // The generated route is mounted, and it refuses a caller without a key.
        expect((await request(url).get('/Notes')).status).toBe(401);
      });
    },
    LONG_TIMEOUT_MS,
  );

  it(
    '[85.2] generates and starts a service without a storage declaration',
    async () => {
      expectSuccess(results.plainGenerate, 'apso generate');
      expectSuccess(build(plainDir), 'npm run build');

      await withService(plainDir, {}, async () => {
        expect(readSchema(plainDir)).not.toHaveProperty('storage');
      });
    },
    LONG_TIMEOUT_MS,
  );

  it('[85.3] reads an authorized file with a token from the generated service', async () => {
    const token = signWithBuiltService(storageDir, 'u1', 'tenant-a');

    const response = await download('tenant-a', token);

    expect(response.status).toBe(200);
    expect(response.body).toEqual(Buffer.from('test'));
  });

  it('[85.4] refuses a token of another tenant', async () => {
    const token = signWithBuiltService(storageDir, 'u2', 'tenant-b');

    const response = await download('tenant-a', token);

    expect(response.status).toBe(404);
    expect(response.body.message).toBe('Storage target not found');
  });

  it('[85.5] refuses an expired token', async () => {
    const token = signWithBuiltService(storageDir, 'u1', 'tenant-a');
    const issuedAt = decodeJwt(token).iat as number;

    // The same token is valid one second before it expires.
    contract.setClock(new Date((issuedAt + 299) * 1000));
    expect((await download('tenant-a', token)).status).toBe(200);

    contract.setClock(new Date((issuedAt + 301) * 1000));
    const response = await download('tenant-a', token);
    expect(response.status).toBe(401);
    expect(response.body.message).toBe('Authentication required');
  });

  it('[85.6] keeps provider keys and the signing key out of the generated files', () => {
    const envFiles = fs.readdirSync(storageDir).filter((name) => name.startsWith('.env'));
    const files = ['src', 'dist', '.apso', '.apsorc', 'package.json', ...envFiles].flatMap(
      (name) => filesBelow(path.join(storageDir, name)),
    );
    expect(files).toEqual(
      expect.arrayContaining([
        path.join(storageDir, SIGNER_SOURCE),
        path.join(storageDir, SIGNER_BUILT),
        path.join(storageDir, 'src/autogen/Note/Note.entity.ts'),
      ]),
    );

    const secretValues = [...Object.values(providerEnv), privateKeyPem];
    const leaks = files.filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      // An escaped or wrapped key becomes one line of base64 text.
      const joined = text.replace(/\\[nr]|\s/g, '');
      return (
        secretValues.some((value) => text.includes(value)) ||
        joined.includes(privateKeyBody) ||
        /R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY/.test(text) ||
        /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)
      );
    });
    expect(leaks.map((file) => path.relative(storageDir, file))).toEqual([]);
  });

  it(
    '[85.7] keeps the storage declaration and the signer after a second generation and build',
    async () => {
      const schema = readSchema(regeneratedDir);
      schema.entities[0].fields.push({ name: 'body', type: 'text' });
      writeSchema(regeneratedDir, schema);
      const kept = ['.apsorc', SIGNER_SOURCE].map((name) => path.join(regeneratedDir, name));
      const recorded = kept.map((file) => fs.readFileSync(file));

      expectSuccess(generate(regeneratedDir), 'second apso generate');
      expectSuccess(build(regeneratedDir), 'second npm run build');

      expect(kept.map((file) => fs.readFileSync(file))).toEqual(recorded);
      expect(readSchema(regeneratedDir).storage).toEqual(STORAGE);

      const apiKey = randomBytes(16).toString('hex');
      await withService(regeneratedDir, { ...deploymentEnv, APSO_API_KEY: apiKey }, async (url) => {
        const created = await request(url)
          .post('/Notes')
          .set('x-api-key', apiKey)
          .send({ title: 'First', body: 'Text' });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ title: 'First', body: 'Text' });
      });

      const token = signWithBuiltService(regeneratedDir, 'u1', 'tenant-a');
      expect((await download('tenant-a', token)).status).toBe(200);
    },
    LONG_TIMEOUT_MS,
  );
});
