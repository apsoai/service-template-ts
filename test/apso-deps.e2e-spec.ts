/**
 * Dependency E2E: run the clean install, lint, type check, build, unit test,
 * and E2E verification scenarios for the updated @apso packages.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

interface CommandResult {
  status: number | null;
  output: string;
}

const root = path.resolve(__dirname, '..');
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 300000;

function runCommand(command: string, args: string[], cwd = root): CommandResult {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER_BYTES,
  });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

function expectSuccess(result: CommandResult, label: string): void {
  if (result.status !== 0) {
    throw new Error(
      `${label} exited with code ${String(result.status)}:\n${result.output}`,
    );
  }
}

function findSpecJsFiles(dir: string): string[] {
  const matches: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      matches.push(...findSpecJsFiles(fullPath));
    } else if (entry.name.endsWith('spec.js')) {
      matches.push(fullPath);
    }
  }
  return matches;
}

function readNpmrc(dir: string): string {
  const npmrcPath = path.join(dir, '.npmrc');
  return fs.existsSync(npmrcPath) ? fs.readFileSync(npmrcPath, 'utf8') : '';
}

describe('Apso dependencies verification (e2e)', () => {
  it(
    '[68.4] passes clean install, lint, type check, build, and tests with the updated @apso packages',
    () => {
      const ciDryRun = runCommand('npm', [
        'ci',
        '--dry-run',
        '--ignore-scripts',
      ]);
      expectSuccess(ciDryRun, 'npm ci --dry-run --ignore-scripts');
      expect(ciDryRun.output).not.toContain('ERESOLVE');

      const lint = runCommand('npm', ['run', 'lint']);
      expectSuccess(lint, 'npm run lint');

      const tscPath = path.join(root, 'node_modules', '.bin', 'tsc');
      const tsc = runCommand(tscPath, [
        '--noEmit',
        '--listFiles',
        '-p',
        'tsconfig.json',
      ]);
      expectSuccess(tsc, 'tsc --noEmit --listFiles -p tsconfig.json');
      expect(tsc.output.replace(/\\/g, '/')).toContain(
        'src/config/apso-deps.spec.ts',
      );

      const build = runCommand('npm', ['run', 'build']);
      expectSuccess(build, 'npm run build');

      const distDir = path.join(root, 'dist');
      expect(fs.existsSync(distDir)).toBe(true);
      expect(findSpecJsFiles(distDir)).toEqual([]);

      const unitTests = runCommand('npm', ['test']);
      expectSuccess(unitTests, 'npm test');
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    '[68.11] passes real npm ci without peer dependency overrides and npm run test:e2e',
    () => {
      expect(readNpmrc(root)).not.toMatch(
        /^\s*(?:legacy-peer-deps|force)(?:\s*=|\s|$)/m,
      );

      // Run npm ci in a disposable copy so Jest keeps node_modules intact.
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apso-deps-ci-'));
      try {
        fs.copyFileSync(
          path.join(root, 'package.json'),
          path.join(tmpDir, 'package.json'),
        );
        fs.copyFileSync(
          path.join(root, 'package-lock.json'),
          path.join(tmpDir, 'package-lock.json'),
        );
        const npmrcPath = path.join(root, '.npmrc');
        if (fs.existsSync(npmrcPath)) {
          fs.copyFileSync(npmrcPath, path.join(tmpDir, '.npmrc'));
        }

        const ci = runCommand('npm', ['ci'], tmpDir);
        expectSuccess(ci, 'npm ci');
        expect(ci.output).not.toContain('ERESOLVE');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // Exclude this file from the nested run to stop infinite recursion.
      const e2e = runCommand('npm', [
        'run',
        'test:e2e',
        '--',
        '--testPathIgnorePatterns=/node_modules/',
        '--testPathIgnorePatterns=apso-deps\\.e2e-spec\\.ts$',
        // The outer run already runs the slow storage test.
        '--testPathIgnorePatterns=/storage\\.e2e-spec\\.ts$',
      ]);
      expectSuccess(e2e, 'npm run test:e2e');
    },
    COMMAND_TIMEOUT_MS,
  );
});
