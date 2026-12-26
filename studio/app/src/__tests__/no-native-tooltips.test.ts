import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const srcRoot = resolve(__dirname, '..');

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (!/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripBlockAndLineComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('UI tooltip consistency guard', () => {
  const files = walkFiles(srcRoot);

  it('uses <UITooltip> instead of native title= on HTML elements and router links', () => {
    const pattern = /<(?:[a-z][a-zA-Z0-9-]*|Link|NavLink|a)\b[^>]*\btitle\s*=/g;
    const violations: string[] = [];

    for (const file of files) {
      if (!file.endsWith('.tsx')) {
        continue;
      }
      const code = stripBlockAndLineComments(readFileSync(file, 'utf8'));
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(code)) !== null) {
        const line = code.slice(0, match.index).split('\n').length;
        const snippet = match[0].replace(/\s+/g, ' ').slice(0, 100);
        violations.push(`${relative(srcRoot, file)}:${line} :: ${snippet}`);
      }
    }

    expect(
      violations,
      `Found native title= attribute(s) — use <UITooltip> from @kb-labs/studio-ui-kit instead:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('does not use cursor: help in studio/app source styles or inline styles', () => {
    const pattern = /\bcursor\s*:\s*['"]?help['"]?|\bcursor\s*:[^;\n}]*['"]help['"]/g;
    const violations: string[] = [];

    for (const file of files) {
      if (!/\.(css|scss|tsx|ts)$/.test(file)) {
        continue;
      }
      const code = stripBlockAndLineComments(readFileSync(file, 'utf8'));
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(code)) !== null) {
        const line = code.slice(0, match.index).split('\n').length;
        violations.push(`${relative(srcRoot, file)}:${line} :: ${match[0]}`);
      }
    }

    expect(
      violations,
      `Found cursor: help — use default cursor + <UITooltip> from @kb-labs/studio-ui-kit instead:\n${violations.join('\n')}`,
    ).toEqual([]);
  });
});
