/**
 * Audit E2E (#56): npm audit gates CI on high and critical production
 * advisories. Each test parses the --json report. A report with an "error"
 * field fails the test, because a registry error is not evidence.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '..');
const fixtures = path.join(__dirname, 'fixtures', 'audit');
const AUDIT_TIMEOUT_MS = 180000;

interface AuditReport {
  error?: unknown;
  vulnerabilities?: Record<string, { severity?: string }>;
  metadata?: { vulnerabilities?: Record<string, number> };
}

function audit(cwd: string, args: string[]): { status: number | null; report: AuditReport } {
  const result = spawnSync('npm', ['audit', ...args, '--json'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  let report: AuditReport;
  try {
    report = JSON.parse(result.stdout) as AuditReport;
  } catch {
    throw new Error(`npm audit did not print a JSON report:\n${result.stdout}${result.stderr}`);
  }
  if (report.error !== undefined) {
    throw new Error(`npm audit reported an error: ${JSON.stringify(report.error)}`);
  }
  return { status: result.status, report };
}

const HIGH_OR_CRITICAL = ['high', 'critical'];

interface WorkflowStep {
  name: string;
  lines: string[];
}

/** The steps of jobs.build in ci.yml, in order, with the raw lines of each. */
function readBuildSteps(workflow: string): WorkflowStep[] {
  const lines = workflow.split(/\r?\n/);
  const stepsAt = lines.findIndex((line) => /^\s*steps:\s*$/.test(line));
  if (stepsAt === -1) throw new Error('ci.yml has no steps');
  const steps: WorkflowStep[] = [];
  let itemIndent: number | null = null;
  for (const line of lines.slice(stepsAt + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.search(/\S/);
    const item = /^(\s*)- /.exec(line);
    if (item && (itemIndent === null || item[1].length === itemIndent)) {
      itemIndent = item[1].length;
      steps.push({ name: '', lines: [line.replace(/^\s*- /, '')] });
    } else if (itemIndent !== null && indent > itemIndent) {
      steps[steps.length - 1].lines.push(line.trim());
    } else {
      break;
    }
  }
  for (const step of steps) {
    const nameLine = step.lines.find((line) => /^name:/.test(line));
    step.name = nameLine ? nameLine.replace(/^name:\s*/, '').replace(/^['"]|['"]$/g, '') : '';
  }
  return steps;
}

describe('npm audit (e2e)', () => {
  it(
    '[56.3] reports zero high or critical production advisories on a fresh install',
    () => {
      const { status, report } = audit(root, ['--omit=dev', '--audit-level=high']);
      expect(status).toBe(0);
      expect(report.metadata?.vulnerabilities?.high).toBe(0);
      expect(report.metadata?.vulnerabilities?.critical).toBe(0);
      expect(report.vulnerabilities?.handlebars?.severity).not.toBe('critical');
    },
    AUDIT_TIMEOUT_MS,
  );

  it(
    '[56.7] fails the audit when a production dependency has a high advisory',
    () => {
      const dir = path.join(fixtures, 'prod-high');
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      expect(pkg.dependencies.lodash).toBe('4.17.20');

      const { status, report } = audit(dir, [
        '--omit=dev',
        '--audit-level=high',
        '--package-lock-only',
      ]);
      expect(status).not.toBe(0);
      expect(HIGH_OR_CRITICAL).toContain(report.vulnerabilities?.lodash?.severity);
    },
    AUDIT_TIMEOUT_MS,
  );

  it(
    '[56.8] passes the audit when only dev dependencies have advisories',
    () => {
      const dir = path.join(fixtures, 'dev-only');
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      expect(pkg.devDependencies.lodash).toBe('4.17.20');
      expect(pkg.dependencies).toBeUndefined();

      const all = audit(dir, ['--audit-level=high', '--package-lock-only']);
      expect(HIGH_OR_CRITICAL).toContain(all.report.vulnerabilities?.lodash?.severity);

      const { status, report } = audit(dir, [
        '--omit=dev',
        '--audit-level=high',
        '--package-lock-only',
      ]);
      expect(status).toBe(0);
      expect(report.vulnerabilities).not.toHaveProperty(['lodash']);
    },
    AUDIT_TIMEOUT_MS,
  );

  it('[56.9] runs the audit step in CI before the build with no bypass', () => {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
    const steps = readBuildSteps(workflow);
    const auditAt = steps.findIndex((step) =>
      step.lines.some((line) => /^run:\s*npm audit --omit=dev --audit-level=high\s*$/.test(line)),
    );
    const installAt = steps.findIndex((step) => step.name === 'Install dependencies');
    const buildAt = steps.findIndex((step) => step.name === 'Build');

    expect(auditAt).toBeGreaterThan(-1);
    expect(installAt).toBeGreaterThan(-1);
    expect(buildAt).toBeGreaterThan(-1);
    expect(auditAt).toBeGreaterThan(installAt);
    expect(auditAt).toBeLessThan(buildAt);

    const auditStep = steps[auditAt];
    expect(auditStep.lines.some((line) => /^continue-on-error:/.test(line))).toBe(false);
    expect(auditStep.lines.join('\n')).not.toContain('|| true');
  });
});
