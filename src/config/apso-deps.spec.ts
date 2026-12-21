import * as fs from 'fs';
import { IncomingMessage } from 'http';
import * as path from 'path';
import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { MCP_INTERNAL_AUTH, McpTool } from '@apso/mcp';
import { configureNestApp } from './nest-app.config';

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

interface PackageManifest {
  dependencies?: Record<string, string>;
}

interface LockfileEntry {
  version?: string;
  dependencies?: Record<string, string>;
}

interface Lockfile {
  packages?: Record<string, LockfileEntry>;
}

const CLI_MINIMUMS: Record<string, string> = {
  '@apso/crud': '1.2.0',
  '@apso/crud-core': '1.2.0',
  '@apso/crud-typeorm': '1.2.0',
  '@apso/crud-request': '1.0.1',
  '@apso/postgrest-request': '1.1.0',
  '@apso/mcp': '0.3.0',
};

const SECURITY_MINIMUMS: Record<string, string> = {
  '@apso/crud': '1.2.0',
  '@apso/crud-core': '1.2.0',
  '@apso/crud-typeorm': '1.2.0',
  '@apso/mcp': '0.3.0',
};

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const CARET_RANGE_PATTERN = /^\^\d+\.\d+\.\d+$/;
const NODE_MODULES_MARKER = 'node_modules/';
const REPO_ROOT = path.resolve(__dirname, '../..');

function parseVersion(raw: unknown): Semver | null {
  if (typeof raw !== 'string' || !VERSION_PATTERN.test(raw)) {
    return null;
  }
  const [major, minor, patch] = raw.split('.').map(Number);
  return { major, minor, patch };
}

function parseCaretRange(raw: unknown): Semver | null {
  if (typeof raw !== 'string' || !CARET_RANGE_PATTERN.test(raw)) {
    return null;
  }
  return parseVersion(raw.slice(1));
}

function compareVersions(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function caretUpperBound(min: Semver): Semver {
  if (min.major > 0) return { major: min.major + 1, minor: 0, patch: 0 };
  if (min.minor > 0) return { major: 0, minor: min.minor + 1, patch: 0 };
  return { major: 0, minor: 0, patch: min.patch + 1 };
}

function satisfiesCaretRange(versionStr: unknown, rangeStr: unknown): boolean {
  const version = parseVersion(versionStr);
  const min = parseCaretRange(rangeStr);
  if (!version || !min) return false;
  return (
    compareVersions(version, min) >= 0 &&
    compareVersions(version, caretUpperBound(min)) < 0
  );
}

function packageNameFromEntryKey(key: string): string | null {
  const idx = key.lastIndexOf(NODE_MODULES_MARKER);
  if (idx === -1) return null;
  return key.slice(idx + NODE_MODULES_MARKER.length);
}

function resolveLockedEntry(
  packages: Record<string, LockfileEntry>,
  consumerKey: string,
  depName: string,
): { key: string; entry: LockfileEntry } | null {
  if (consumerKey !== '') {
    let current = consumerKey;
    while (true) {
      const candidate = `${current}/${NODE_MODULES_MARKER}${depName}`;
      if (Object.prototype.hasOwnProperty.call(packages, candidate)) {
        return { key: candidate, entry: packages[candidate] };
      }
      const parentIdx = current.lastIndexOf(`/${NODE_MODULES_MARKER}`);
      if (parentIdx === -1) break;
      current = current.slice(0, parentIdx);
    }
  }
  const rootCandidate = `${NODE_MODULES_MARKER}${depName}`;
  if (Object.prototype.hasOwnProperty.call(packages, rootCandidate)) {
    return { key: rootCandidate, entry: packages[rootCandidate] };
  }
  return null;
}

function validateManifest(
  manifest: PackageManifest,
  minimums: Record<string, string> = CLI_MINIMUMS,
): string[] {
  const errors: string[] = [];
  const deps = manifest.dependencies ?? {};

  for (const [pkg, minStr] of Object.entries(minimums)) {
    const range = deps[pkg];
    if (typeof range !== 'string') {
      errors.push(`${pkg}: missing dependency declaration (minimum ${minStr})`);
      continue;
    }
    const parsedRange = parseCaretRange(range);
    if (!parsedRange) {
      errors.push(
        `${pkg}: invalid caret range "${range}" (minimum ${minStr})`,
      );
      continue;
    }
    const minVersion = parseVersion(minStr);
    if (minVersion && compareVersions(parsedRange, minVersion) < 0) {
      errors.push(`${pkg}: range "${range}" is below minimum ${minStr}`);
    }
  }

  for (const [pkg, range] of Object.entries(deps)) {
    if (!pkg.startsWith('@apso/') || pkg in minimums) continue;
    if (!parseCaretRange(range)) {
      errors.push(`${pkg}: invalid caret range "${range}"`);
    }
  }

  return errors;
}

function validateSecurityMinimums(
  lockfile: Lockfile,
  securityMinimums: Record<string, string> = SECURITY_MINIMUMS,
): string[] {
  const errors: string[] = [];
  const packages = lockfile.packages ?? {};

  for (const [key, entry] of Object.entries(packages)) {
    const pkg = packageNameFromEntryKey(key);
    if (!pkg || !(pkg in securityMinimums)) continue;
    const minStr = securityMinimums[pkg];
    const minVersion = parseVersion(minStr);
    const version = parseVersion(entry?.version);
    if (!version) {
      errors.push(
        `${pkg}: invalid lockfile version "${String(entry?.version)}" at ${key} (minimum ${minStr})`,
      );
      continue;
    }
    if (minVersion && compareVersions(version, minVersion) < 0) {
      errors.push(
        `${pkg}: version "${entry.version}" at ${key} is below security minimum ${minStr}`,
      );
    }
  }

  return errors;
}

function validateLockfile(
  manifest: PackageManifest,
  lockfile: Lockfile,
  minimums: Record<string, string> = CLI_MINIMUMS,
  securityMinimums: Record<string, string> = SECURITY_MINIMUMS,
): string[] {
  const errors = validateManifest(manifest, minimums);
  const packages = lockfile.packages ?? {};
  const manifestDeps = manifest.dependencies ?? {};
  const rootLockDeps = packages['']?.dependencies ?? {};

  const rootApsoNames = new Set([
    ...Object.keys(manifestDeps).filter((name) => name.startsWith('@apso/')),
    ...Object.keys(rootLockDeps).filter((name) => name.startsWith('@apso/')),
  ]);

  for (const pkg of rootApsoNames) {
    const hasManifest = Object.prototype.hasOwnProperty.call(manifestDeps, pkg);
    const hasRootLock = Object.prototype.hasOwnProperty.call(rootLockDeps, pkg);
    if (!hasManifest) {
      errors.push(`${pkg}: present in lockfile root but missing in manifest`);
      continue;
    }
    if (!hasRootLock) {
      errors.push(`${pkg}: missing from packages[''].dependencies in lockfile`);
      continue;
    }
    const manifestRange = manifestDeps[pkg];
    const rootLockRange = rootLockDeps[pkg];
    if (rootLockRange !== manifestRange) {
      errors.push(
        `${pkg}: lockfile root range "${rootLockRange}" does not match manifest range "${manifestRange}"`,
      );
    }
    const resolved = resolveLockedEntry(packages, '', pkg);
    if (!resolved) {
      errors.push(`${pkg}: missing lockfile entry node_modules/${pkg}`);
      continue;
    }
    const version = resolved.entry?.version;
    if (!parseVersion(version)) {
      errors.push(
        `${pkg}: invalid lockfile version "${String(version)}" at ${resolved.key}`,
      );
      continue;
    }
    if (
      parseCaretRange(manifestRange) &&
      !satisfiesCaretRange(version, manifestRange)
    ) {
      errors.push(
        `${pkg}: locked version "${version}" at ${resolved.key} does not satisfy "${manifestRange}"`,
      );
    }
  }

  for (const [consumerKey, consumerEntry] of Object.entries(packages)) {
    if (consumerKey === '') continue;
    for (const [depName, depRange] of Object.entries(
      consumerEntry?.dependencies ?? {},
    )) {
      if (!depName.startsWith('@apso/')) continue;
      if (!parseCaretRange(depRange)) {
        errors.push(
          `${depName}: invalid consumer caret range "${depRange}" required by ${consumerKey}`,
        );
        continue;
      }
      const resolved = resolveLockedEntry(packages, consumerKey, depName);
      if (!resolved) {
        errors.push(
          `${depName}: missing lockfile entry required by ${consumerKey}`,
        );
        continue;
      }
      const version = resolved.entry?.version;
      if (!parseVersion(version)) {
        errors.push(
          `${depName}: invalid lockfile version "${String(version)}" at ${resolved.key} required by ${consumerKey}`,
        );
        continue;
      }
      if (!satisfiesCaretRange(version, depRange)) {
        errors.push(
          `${depName}: locked version "${version}" at ${resolved.key} does not satisfy "${depRange}" required by ${consumerKey}`,
        );
      }
    }
  }

  errors.push(...validateSecurityMinimums(lockfile, securityMinimums));
  return errors;
}

function readJson<T>(relativePath: string): T {
  const fullPath = path.join(REPO_ROOT, relativePath);
  return JSON.parse(fs.readFileSync(fullPath, 'utf8')) as T;
}

function buildMinimumManifest(
  overrides: Record<string, string> = {},
): PackageManifest {
  const dependencies: Record<string, string> = {};
  for (const [pkg, min] of Object.entries(CLI_MINIMUMS)) {
    dependencies[pkg] = `^${min}`;
  }
  return { dependencies: { ...dependencies, ...overrides } };
}

function buildMinimumLockfile(
  manifest: PackageManifest,
  entryOverrides: Record<string, LockfileEntry> = {},
): Lockfile {
  const deps = manifest.dependencies ?? {};
  const packages: Record<string, LockfileEntry> = {
    '': { dependencies: { ...deps } },
  };
  for (const [pkg, min] of Object.entries(CLI_MINIMUMS)) {
    packages[`${NODE_MODULES_MARKER}${pkg}`] = { version: min };
  }
  for (const [key, entry] of Object.entries(entryOverrides)) {
    packages[key] = entry;
  }
  return { packages };
}

@Controller('ping')
class PingController {
  @Get()
  @McpTool({ name: 'ping_tool', description: 'Return pong' })
  ping() {
    return { pong: true };
  }
}

describe('apso dependency ranges and lockfile alignment', () => {
  it('[68.1] declares each @apso/crud and @apso/mcp range at or above the CLI minimum', () => {
    const manifest = readJson<PackageManifest>('package.json');
    expect(validateManifest(manifest)).toEqual([]);
    expect(manifest.dependencies?.['@apso/crud']).toBe('^1.5.0');
    expect(manifest.dependencies?.['@apso/crud-core']).toBe('^1.3.0');
    expect(manifest.dependencies?.['@apso/crud-typeorm']).toBe('^1.5.0');
    const crudRequestMin = parseCaretRange(
      manifest.dependencies?.['@apso/crud-request'],
    );
    expect(crudRequestMin).not.toBeNull();
    expect(
      compareVersions(crudRequestMin as Semver, { major: 1, minor: 0, patch: 1 }),
    ).toBeGreaterThanOrEqual(0);
    expect(manifest.dependencies?.['@apso/postgrest-request']).toBe('^1.1.0');
    expect(manifest.dependencies?.['@apso/mcp']).toBe('^0.5.0');
  });

  it('[56.2] declares the @apso packages that accept NestJS 11 as a peer', () => {
    const manifest = readJson<PackageManifest>('package.json');
    const lockfile = readJson<Lockfile>('package-lock.json');
    const deps = manifest.dependencies ?? {};
    expect(deps['@apso/crud']).toBe('^1.5.0');
    expect(deps['@apso/crud-typeorm']).toBe('^1.5.0');
    expect(deps['@apso/mcp']).toBe('^0.5.0');
    expect(deps['@apso/logging']).toBe('^0.2.0');
    expect(validateManifest(manifest)).toEqual([]);
    expect(validateLockfile(manifest, lockfile)).toEqual([]);
  });

  it('[68.2] resolves every @apso/* package in package-lock.json inside its declared range', () => {
    const manifest = readJson<PackageManifest>('package.json');
    const lockfile = readJson<Lockfile>('package-lock.json');
    expect(validateLockfile(manifest, lockfile)).toEqual([]);
    const rootLockDeps = lockfile.packages?.['']?.dependencies ?? {};
    for (const [pkg, range] of Object.entries(manifest.dependencies ?? {})) {
      if (!pkg.startsWith('@apso/')) continue;
      expect(rootLockDeps[pkg]).toBe(range);
      const entry = lockfile.packages?.[`${NODE_MODULES_MARKER}${pkg}`];
      expect(satisfiesCaretRange(entry?.version, range)).toBe(true);
    }
  });

  it('[68.3] resolves @apso/mcp to a 0.5.x version that exports MCP_INTERNAL_AUTH', () => {
    const lockfile = readJson<Lockfile>('package-lock.json');
    const mcpVersion = lockfile.packages?.['node_modules/@apso/mcp']?.version;
    expect(satisfiesCaretRange(mcpVersion, '^0.5.0')).toBe(true);
    expect(MCP_INTERNAL_AUTH).toBe('APSO_MCP_INTERNAL_AUTH');
  });

  it('[68.5] keeps @apso/crud-request at ^1.0.2, @apso/postgrest-request at ^1.1.0, and @apso/logging at ^0.2.0', () => {
    const manifest = readJson<PackageManifest>('package.json');
    expect(manifest.dependencies?.['@apso/crud-request']).toBe('^1.0.2');
    expect(manifest.dependencies?.['@apso/postgrest-request']).toBe('^1.1.0');
    expect(manifest.dependencies?.['@apso/logging']).toBe('^0.2.0');
  });

  it.each([
    ['@apso/crud', '^1.1.0', '1.2.0'],
    ['@apso/crud-core', '^1.1.0', '1.2.0'],
    ['@apso/crud-typeorm', '^1.1.2', '1.2.0'],
    ['@apso/crud-request', '^1.0.0', '1.0.1'],
    ['@apso/postgrest-request', '^1.0.9', '1.1.0'],
    ['@apso/mcp', '^0.2.0', '0.3.0'],
  ])(
    '[68.6] rejects %s declared at %s below minimum %s',
    (pkg, range, minimum) => {
      const manifest = buildMinimumManifest({ [pkg]: range });
      const errors = validateManifest(manifest);
      expect(
        errors.some((err) => err.includes(pkg) && err.includes(minimum)),
      ).toBe(true);
    },
  );

  it.each([
    ['@apso/crud', '', 'node_modules/@apso/crud', '^1.2.0', '1.1.0'],
    ['@apso/mcp', '', 'node_modules/@apso/mcp', '^0.3.0', '0.4.0'],
    [
      '@apso/crud-core',
      'node_modules/@apso/crud',
      'node_modules/@apso/crud/node_modules/@apso/crud-core',
      '^1.2.0',
      '1.1.0',
    ],
    [
      '@apso/crud-core',
      'node_modules/@apso/crud',
      'node_modules/@apso/crud-core',
      '^1.2.0',
      '1.1.0',
    ],
  ])(
    '[68.7] rejects %s (consumer %j) resolved at %s = %s outside %s',
    (pkg, consumer, entry, range, version) => {
      const manifest = buildMinimumManifest({ [pkg]: range });
      const overrides: Record<string, LockfileEntry> = {
        [entry]: { version },
      };
      if (consumer !== '') {
        overrides[consumer] = {
          version: '1.2.0',
          dependencies: { [pkg]: range },
        };
      }
      const lockfile = buildMinimumLockfile(manifest, overrides);
      const errors = validateLockfile(manifest, lockfile, {}, {});
      expect(
        errors.some(
          (err) =>
            err.includes(pkg) &&
            err.includes(version) &&
            (consumer === '' || err.includes(consumer)),
        ),
      ).toBe(true);
    },
  );

  it.each([
    ['@apso/crud', 'node_modules/@apso/crud', '1.1.0', '1.2.0'],
    [
      '@apso/crud-core',
      'node_modules/@apso/crud/node_modules/@apso/crud-core',
      '1.1.0',
      '1.2.0',
    ],
    ['@apso/crud-typeorm', 'node_modules/@apso/crud-typeorm', '1.1.2', '1.2.0'],
    ['@apso/mcp', 'node_modules/@apso/mcp', '0.2.0', '0.3.0'],
  ])(
    '[68.8] refuses lockfile with %s at %s (%s) below security minimum %s',
    (pkg, entry, version, minimum) => {
      const manifest = buildMinimumManifest();
      const lockfile = buildMinimumLockfile(manifest, {
        [entry]: { version },
      });
      const errors = validateSecurityMinimums(lockfile);
      expect(
        errors.some((err) => err.includes(pkg) && err.includes(minimum)),
      ).toBe(true);
    },
  );

  it.each([
    ['missing-manifest-dependency', '@apso/mcp'],
    ['missing-root-lock-dependency', '@apso/crud'],
    ['missing-lockfile-entry', '@apso/mcp'],
    ['invalid-lockfile-version', '@apso/crud'],
  ])('[68.9] rejects %s for %s', (testCase, pkg) => {
    const manifest = buildMinimumManifest();
    const lockfile = buildMinimumLockfile(manifest);

    if (testCase === 'missing-manifest-dependency') {
      delete manifest.dependencies?.[pkg];
    } else if (testCase === 'missing-root-lock-dependency') {
      delete lockfile.packages?.['']?.dependencies?.[pkg];
    } else if (testCase === 'missing-lockfile-entry') {
      delete lockfile.packages?.[`${NODE_MODULES_MARKER}${pkg}`];
    } else if (testCase === 'invalid-lockfile-version') {
      const packages = lockfile.packages ?? {};
      packages[`${NODE_MODULES_MARKER}${pkg}`] = { version: 'next' };
      lockfile.packages = packages;
    }

    const errors = validateLockfile(manifest, lockfile);
    expect(errors.some((err) => err.includes(pkg))).toBe(true);
  });

  it.each([
    ['>=0.3.0', '0.3.0'],
    ['~0.3.0', '0.3.0'],
    ['^0.3.0 || ^0.4.0', '0.3.0'],
    ['^0.3.0-alpha.1', '0.3.0-alpha.1'],
    ['file:../mcp', '0.3.0'],
    ['^0.3.0', '0.3.0-rc.1'],
    ['^0.3.0', '0.4.0'],
    ['^0.0.1', '0.0.2'],
  ])(
    '[68.10] rejects unsupported range %s with resolved version %s for @apso/mcp',
    (range, version) => {
      const manifest = buildMinimumManifest({ '@apso/mcp': range });
      const lockfile = buildMinimumLockfile(manifest, {
        'node_modules/@apso/mcp': { version },
      });
      const errors = validateLockfile(manifest, lockfile, {}, {});
      expect(errors.some((err) => err.includes('@apso/mcp'))).toBe(true);
    },
  );
});

describe('MCP internal endpoint', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('[68.12] serves /mcp/internal through configureNestApp and enforces MCP_INTERNAL_AUTH', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [PingController],
      providers: [
        {
          provide: MCP_INTERNAL_AUTH,
          useValue: {
            authorizationServers: [],
            verify: async (req: IncomingMessage) => {
              if (req.headers['x-api-key'] !== 'test-internal-key') {
                throw new Error('Unauthorized');
              }
            },
          },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    await configureNestApp(app);
    await app.init();

    const payload = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    };

    const publicRes = await request(app.getHttpServer())
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .send(payload);
    expect(publicRes.status).toBe(404);

    const unauthRes = await request(app.getHttpServer())
      .post('/mcp/internal')
      .set('Accept', 'application/json, text/event-stream')
      .send(payload);
    expect(unauthRes.status).toBe(401);

    const authRes = await request(app.getHttpServer())
      .post('/mcp/internal')
      .set('Accept', 'application/json, text/event-stream')
      .set('x-api-key', 'test-internal-key')
      .send(payload);
    expect(authRes.status).toBe(200);
    expect(authRes.text).toContain('ping_tool');
  });
});
