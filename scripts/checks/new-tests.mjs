#!/usr/bin/env node
import { writeCheckResult } from './lib/check-result.mjs';
/**
 * new-tests check
 *
 * Finds newly added .ts/.tsx source files that have no corresponding test file.
 * Recognizes sibling *.{test,spec}.{ts,tsx}, __tests__/*.{test,spec}.{ts,tsx},
 * and package tests/** matching basename.
 *
 * Outputs the kb-devkit external-check contract:
 *   { issues: Array<{ check, severity, file, message, fix }> }
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, dirname, basename, extname } from 'node:path';

const cwd = process.cwd();

function resolveDiffRef() {
  const configured = process.env.KB_DEVKIT_BASE_REF;
  if (configured) {
    return configured.includes('..') ? configured : `${configured}...HEAD`;
  }
  try {
    const mergeBase = execFileSync('git', ['merge-base', 'origin/master', 'HEAD'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (mergeBase) {
      return `${mergeBase}...HEAD`;
    }
  } catch {
    // Offline or shallow clone without origin/master — fall back safely to HEAD.
  }
  return 'HEAD...HEAD';
}

/** Get files added in this diff within the current package dir */
function getNewFiles() {
  const diffRef = resolveDiffRef();
  const out = execFileSync('git', ['diff', '--diff-filter=A', '--name-only', diffRef, '--'], {
    cwd,
    encoding: 'utf-8',
  }).trim();
  if (!out) return [];
  return out.split('\n').filter(Boolean);
}

function collectTestBasenames(dir, out = new Set()) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestBasenames(full, out);
    } else if (entry.isFile()) {
      const m = entry.name.match(/^(.+?)(?:\.cli|\.integration|\.e2e)?\.(?:spec|test)\.tsx?$/);
      if (m) out.add(m[1]);
    }
  }
  return out;
}

/** Check if a source file has a matching test file */
function hasTest(file, packageTestBasenames) {
  const dir = dirname(file);
  const ext = extname(file);
  const name = basename(file, ext);

  const candidates = [
    join(cwd, dir, `${name}.spec.ts`),
    join(cwd, dir, `${name}.test.ts`),
    join(cwd, dir, `${name}.spec.tsx`),
    join(cwd, dir, `${name}.test.tsx`),
    join(cwd, dir, '__tests__', `${name}.ts`),
    join(cwd, dir, '__tests__', `${name}.tsx`),
    join(cwd, dir, '__tests__', `${name}.spec.ts`),
    join(cwd, dir, '__tests__', `${name}.test.ts`),
    join(cwd, dir, '__tests__', `${name}.spec.tsx`),
    join(cwd, dir, '__tests__', `${name}.test.tsx`),
  ];

  return candidates.some(existsSync) || packageTestBasenames.has(name);
}

/** Skip files that are themselves tests, barrels, stories, or pure types/constants */
function isSourceFile(file) {
  if (!file.endsWith('.ts') && !file.endsWith('.tsx')) return false;
  if (file.endsWith('.d.ts')) return false;
  if (/\.(spec|test)\.tsx?$/.test(file)) return false;
  if (/\.stories\.tsx?$/.test(file)) return false;
  if (file.includes('__tests__/') || file.startsWith('tests/') || file.includes('/tests/')) return false;
  const base = basename(file);
  if (base === 'index.ts' || base === 'index.tsx' || base === 'constants.ts' || base === 'types.ts') return false;
  return true;
}

const newFiles = getNewFiles();
const sourceFiles = newFiles.filter(isSourceFile);
const packageTestBasenames = sourceFiles.length > 0 ? collectTestBasenames(join(cwd, 'tests')) : new Set();
const missing = sourceFiles.filter((f) => !hasTest(f, packageTestBasenames));

const issues = missing.map((file) => {
  const ext = extname(file);
  const base = basename(file, ext);
  return {
    check: 'new-tests',
    severity: 'warning',
    file,
    message: 'New source file has no corresponding test',
    fix: `Create ${dirname(file)}/${base}.test${ext}`,
  };
});

writeCheckResult(issues);
