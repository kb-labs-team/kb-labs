#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHECK_RESULT_FILE_ENV, writeCheckResult } from './lib/check-result.mjs';

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const SKIP_DIR_SEGMENTS = ['e2e/', 'templates/', 'testdata/', '__tests__/', 'tests/', 'test/'];
const NEXT_APP_SPECIAL_FILES = new Set([
  'page.tsx',
  'layout.tsx',
  'loading.tsx',
  'error.tsx',
  'not-found.tsx',
  'opengraph-image.tsx',
  'global-error.tsx',
  'template.tsx',
  'default.tsx',
]);

function resolveDiffRef(cwd) {
  const configured = process.env.KB_DEVKIT_BASE_REF?.trim();
  if (configured) {
    return configured.includes('..') ? configured : `${configured}...HEAD`;
  }
  for (const candidate of ['origin/master', 'origin/main']) {
    try {
      const mergeBase = execFileSync('git', ['merge-base', candidate, 'HEAD'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: GIT_MAX_BUFFER,
      }).trim();
      if (mergeBase) return `${mergeBase}...HEAD`;
    } catch {
      // Offline or shallow clone without remote branch — try next candidate.
    }
  }
  return 'HEAD...HEAD';
}

function getNewFiles(cwd) {
  const diffRef = resolveDiffRef(cwd);
  try {
    const out = execFileSync('git', ['diff', '--diff-filter=A', '--name-only', diffRef, '--'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: GIT_MAX_BUFFER,
    }).trim();
    return out ? out.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function collectTestBasenames(dir, out = new Set()) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestBasenames(full, out);
    } else if (entry.isFile()) {
      const m = entry.name.match(/^(.+?)(?:\.schema|\.cli|\.handler|\.integration|\.e2e)?\.(?:spec|test)\.tsx?$/);
      if (m) out.add(m[1]);
    }
  }
  return out;
}

function findEnclosingPackageRoot(absDir, workspaceRoot, cache) {
  const rootResolved = resolve(workspaceRoot);
  let cur = resolve(absDir);
  const visited = [];
  while (true) {
    if (cache.has(cur)) {
      const hit = cache.get(cur);
      for (const v of visited) cache.set(v, hit);
      return hit;
    }
    visited.push(cur);
    if (existsSync(join(cur, 'package.json'))) {
      for (const v of visited) cache.set(v, cur);
      return cur;
    }
    if (cur === rootResolved) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const v of visited) cache.set(v, rootResolved);
  return rootResolved;
}

function shouldSkipPath(file) {
  const normalized = file.replace(/\\/g, '/');
  for (const seg of SKIP_DIR_SEGMENTS) {
    if (normalized.startsWith(seg) || normalized.includes(`/${seg}`)) return true;
  }
  if (/^sites\/.+\/app\//.test(normalized) && NEXT_APP_SPECIAL_FILES.has(basename(normalized))) {
    return true;
  }
  return false;
}

function isGoSourceFile(file) {
  if (!file.endsWith('.go')) return false;
  const base = basename(file);
  if (base.endsWith('_test.go') || base === 'doc.go' || base.endsWith('.pb.go') || base.endsWith('_gen.go')) {
    return false;
  }
  return !shouldSkipPath(file);
}

function isTsSourceFile(file) {
  if (!file.endsWith('.ts') && !file.endsWith('.tsx')) return false;
  if (file.endsWith('.d.ts')) return false;
  if (/\.(?:spec|test)\.tsx?$/.test(file)) return false;
  if (/\.stories\.tsx?$/.test(file)) return false;
  if (/\.config\.m?ts$/.test(file)) return false;
  if (shouldSkipPath(file)) return false;
  const base = basename(file);
  if (base === 'index.ts' || base === 'index.tsx' || base === 'constants.ts' || base === 'types.ts' || base.endsWith('.types.ts')) {
    return false;
  }
  return true;
}

function hasGoTest(file, workspaceRoot, goDirCache) {
  const absDir = join(workspaceRoot, dirname(file));
  if (!goDirCache.has(absDir)) {
    let found = false;
    if (existsSync(absDir)) {
      found = readdirSync(absDir).some((name) => name.endsWith('_test.go'));
    }
    goDirCache.set(absDir, found);
  }
  return goDirCache.get(absDir);
}

function hasTsTest(file, workspaceRoot, pkgRootCache, pkgTestsCache) {
  const absDir = join(workspaceRoot, dirname(file));
  const ext = extname(file);
  const name = basename(file, ext);
  const normalizedName = name.replace(/\.(?:schema|cli|handler)$/, '');

  const candidates = [
    join(absDir, `${name}.spec.ts`),
    join(absDir, `${name}.test.ts`),
    join(absDir, `${name}.spec.tsx`),
    join(absDir, `${name}.test.tsx`),
    join(absDir, '__tests__', `${name}.ts`),
    join(absDir, '__tests__', `${name}.tsx`),
    join(absDir, '__tests__', `${name}.spec.ts`),
    join(absDir, '__tests__', `${name}.test.ts`),
    join(absDir, '__tests__', `${name}.spec.tsx`),
    join(absDir, '__tests__', `${name}.test.tsx`),
  ];
  if (candidates.some(existsSync)) return true;

  const pkgRoot = findEnclosingPackageRoot(absDir, workspaceRoot, pkgRootCache);
  if (!pkgTestsCache.has(pkgRoot)) {
    const basenames = new Set();
    for (const relTestDir of ['tests', 'test', '__tests__', 'src/__tests__']) {
      collectTestBasenames(join(pkgRoot, relTestDir), basenames);
    }
    pkgTestsCache.set(pkgRoot, basenames);
  }
  const basenames = pkgTestsCache.get(pkgRoot);
  return basenames.has(name) || basenames.has(normalizedName);
}

export function findMissingTestsForNewFiles(files, workspaceRoot) {
  const pkgRootCache = new Map();
  const pkgTestsCache = new Map();
  const goDirCache = new Map();
  const issues = [];

  for (const file of files) {
    if (isGoSourceFile(file)) {
      if (!hasGoTest(file, workspaceRoot, goDirCache)) {
        const stem = basename(file, '.go');
        issues.push({
          check: 'new-tests',
          severity: 'error',
          file,
          message: 'New Go source file has no corresponding *_test.go in its package directory',
          fix: `Create ${dirname(file)}/${stem}_test.go`,
        });
      }
      continue;
    }

    if (isTsSourceFile(file)) {
      if (!hasTsTest(file, workspaceRoot, pkgRootCache, pkgTestsCache)) {
        const ext = extname(file);
        const base = basename(file, ext);
        issues.push({
          check: 'new-tests',
          severity: 'error',
          file,
          message: 'New source file has no corresponding test',
          fix: `Create ${dirname(file)}/${base}.test${ext}`,
        });
      }
    }
  }

  return issues;
}

function main() {
  const cwd = process.cwd();
  const newFiles = getNewFiles(cwd);
  const issues = findMissingTestsForNewFiles(newFiles, cwd);
  writeCheckResult(issues);
  if (!process.env[CHECK_RESULT_FILE_ENV] && issues.some((i) => i.severity === 'error')) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
