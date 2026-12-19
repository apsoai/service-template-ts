/**
 * Install E2E: the GraphQL packages resolve with the template's NestJS 10
 * packages, with no peer dependency override.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '..');

function run(args: string[]) {
  const result = spawnSync('npm', args, { cwd: root, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('Install (e2e)', () => {
  it('[63.6] resolves the GraphQL packages without peer dependency errors', () => {
    const ci = run(['ci', '--dry-run', '--ignore-scripts']);
    expect(ci.status).toBe(0);
    expect(ci.output).not.toContain('ERESOLVE');

    const npmrc = path.join(root, '.npmrc');
    const npmrcText = fs.existsSync(npmrc) ? fs.readFileSync(npmrc, 'utf8') : '';
    expect(npmrcText).not.toMatch(/legacy-peer-deps|^\s*force\s*=/m);

    const ls = run([
      'ls',
      '@nestjs/graphql',
      '@nestjs/apollo',
      '@ptc-org/nestjs-query-graphql',
      '@ptc-org/nestjs-query-typeorm',
    ]);
    expect(ls.status).toBe(0);
  });
});
