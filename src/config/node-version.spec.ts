import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../..');

interface YamlLine {
  indent: number;
  text: string;
}

function toYamlLines(content: string): YamlLine[] {
  return content
    .split(/\r?\n/)
    .map((raw) => {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        return null;
      }
      const indent = raw.search(/\S/);
      return { indent, text: trimmed };
    })
    .filter((line): line is YamlLine => line !== null);
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripInlineComment(value: string): string {
  let quote: string | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function findBlock(
  lines: YamlLine[],
  start: number,
  end: number,
  parentIndent: number,
  key: string,
  allowIndentlessSequence = false,
): {
  header: YamlLine;
  bodyStart: number;
  bodyEnd: number;
  inlineValue: string;
} | null {
  let childIndent: number | null = null;
  const prefix = `${key}:`;

  for (let i = start; i < end; i += 1) {
    const line = lines[i];
    if (line.indent <= parentIndent) {
      break;
    }
    if (childIndent === null) {
      childIndent = line.indent;
    }
    if (line.indent !== childIndent) {
      continue;
    }
    if (line.text === prefix || line.text.startsWith(`${prefix} `)) {
      const inlineValue = stripInlineComment(line.text.slice(prefix.length));
      let bodyEnd = i + 1;
      while (bodyEnd < end) {
        const next = lines[bodyEnd];
        if (next.indent > line.indent) {
          bodyEnd += 1;
          continue;
        }
        if (
          allowIndentlessSequence &&
          next.indent === line.indent &&
          (next.text === '-' || next.text.startsWith('- '))
        ) {
          bodyEnd += 1;
          continue;
        }
        break;
      }
      return { header: line, bodyStart: i + 1, bodyEnd, inlineValue };
    }
  }
  return null;
}

function parseNodeVersionList(workflow: string): string[] {
  const lines = toYamlLines(workflow);
  let start = 0;
  let end = lines.length;
  let parentIndent = -1;
  let inlineValue = '';

  const pathKeys = ['jobs', 'build', 'strategy', 'matrix', 'node-version'];
  for (let idx = 0; idx < pathKeys.length; idx += 1) {
    const key = pathKeys[idx];
    const block = findBlock(
      lines,
      start,
      end,
      parentIndent,
      key,
      idx === pathKeys.length - 1,
    );
    if (!block) {
      throw new Error(
        `Missing key "${key}" in jobs.build.strategy.matrix.node-version`,
      );
    }
    start = block.bodyStart;
    end = block.bodyEnd;
    parentIndent = block.header.indent;
    inlineValue = block.inlineValue;
  }

  if (inlineValue.startsWith('[') && inlineValue.endsWith(']')) {
    return inlineValue
      .slice(1, -1)
      .split(',')
      .map((item) => stripQuotes(item))
      .filter((item) => item.length > 0);
  }

  const versions: string[] = [];
  for (let i = start; i < end; i += 1) {
    const line = lines[i];
    if (line.text.startsWith('- ')) {
      versions.push(stripQuotes(stripInlineComment(line.text.slice(2))));
    }
  }
  return versions;
}

function findSetupNodeVersion(workflow: string): string | null {
  const lines = toYamlLines(workflow);
  const jobs = findBlock(lines, 0, lines.length, -1, 'jobs');
  const build =
    jobs &&
    findBlock(lines, jobs.bodyStart, jobs.bodyEnd, jobs.header.indent, 'build');
  const steps =
    build &&
    findBlock(
      lines,
      build.bodyStart,
      build.bodyEnd,
      build.header.indent,
      'steps',
      true,
    );
  if (!steps) {
    return null;
  }

  let stepIndent: number | null = null;
  for (let i = steps.bodyStart; i < steps.bodyEnd; i += 1) {
    const line = lines[i];
    if (stepIndent === null && line.text.startsWith('- ')) {
      stepIndent = line.indent;
    }
    if (
      stepIndent === null ||
      line.indent !== stepIndent ||
      !line.text.startsWith('- ')
    ) {
      continue;
    }

    let stepEnd = i + 1;
    while (stepEnd < steps.bodyEnd && lines[stepEnd].indent > stepIndent) {
      stepEnd += 1;
    }

    const afterDash = line.text.slice(1);
    const offset = afterDash.search(/\S/);
    const firstEntry: YamlLine = {
      indent: stepIndent + 1 + (offset === -1 ? 1 : offset),
      text: afterDash.trim(),
    };
    const stepLines = [firstEntry, ...lines.slice(i + 1, stepEnd)];
    const uses = findBlock(stepLines, 0, stepLines.length, stepIndent, 'uses');
    if (
      uses &&
      stripQuotes(uses.inlineValue).startsWith('actions/setup-node')
    ) {
      const withBlock = findBlock(
        stepLines,
        0,
        stepLines.length,
        stepIndent,
        'with',
      );
      const nodeVersion =
        withBlock &&
        findBlock(
          stepLines,
          withBlock.bodyStart,
          withBlock.bodyEnd,
          withBlock.header.indent,
          'node-version',
        );
      return nodeVersion ? stripQuotes(nodeVersion.inlineValue) : null;
    }
  }

  return null;
}

describe('Node version configuration', () => {
  const nvmrcPath = path.join(REPO_ROOT, '.nvmrc');
  const ciWorkflowPath = path.join(REPO_ROOT, '.github/workflows/ci.yml');
  const packageJsonPath = path.join(REPO_ROOT, 'package.json');

  it('[69.1] pins Node 22 in .nvmrc', () => {
    const content = fs.readFileSync(nvmrcPath, 'utf8');
    expect(content.trim()).toBe('22');
  });

  it('[69.2] sets the CI Node matrix to 22.x and 24.x', () => {
    const workflow = fs.readFileSync(ciWorkflowPath, 'utf8');
    expect(parseNodeVersionList(workflow)).toEqual(['22.x', '24.x']);
    expect(findSetupNodeVersion(workflow)).toBe('${{ matrix.node-version }}');
  });

  it('[69.4] omits Node 18 and Node 20 from .nvmrc and the CI matrix', () => {
    const nvmrc = fs.readFileSync(nvmrcPath, 'utf8');
    const workflow = fs.readFileSync(ciWorkflowPath, 'utf8');
    const matrix = parseNodeVersionList(workflow);

    expect(nvmrc).not.toContain('lts/hydrogen');
    expect(nvmrc).not.toContain('18');
    expect(nvmrc).not.toContain('20');
    expect(matrix).not.toContain('18');
    expect(matrix).not.toContain('18.x');
    expect(matrix).not.toContain('20');
    expect(matrix).not.toContain('20.x');
  });

  it('[69.5] keeps engines.node at ">=22" when package.json defines it', () => {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
      engines?: { node?: string };
    };
    const nodeEngine = pkg.engines?.node;
    expect(nodeEngine === undefined || nodeEngine === '>=22').toBe(true);
  });
});
