#!/usr/bin/env node
/**
 * Guards against pseudo-tests that mock internal `src/core/*` or `http-client`
 * modules inside CLI/REST handler test files instead of exercising real core
 * logic against temp fixtures or local loopback servers.
 *
 * Usage:
 *   node scripts/checks/check-no-internal-core-mocks.mjs [--root <dir>] [--json] [--report-only]
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHECK_RESULT_FILE_ENV, writeCheckResult } from './lib/check-result.mjs';

const MOCK_CALL_RE = /\bvi\.mock\s*\(\s*(['"`])([^'"`]+)\1/g;

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.kb', 'coverage']);

/**
 * Strip JS/TS comments while preserving line numbers so commented examples do
 * not trigger false positives.
 */
function stripCommentsPreservingLines(source) {
  let out = '';
  let i = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      } else {
        out += ' ';
      }
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    if (inSingle) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }

    if (inTemplate) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '`') inTemplate = false;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      out += ch;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Classify a mocked module specifier, or return null if allowed.
 * @param {string} specifier
 * @returns {'internal-core' | 'http-client' | null}
 */
export function classifyMockSpecifier(specifier) {
  const normalized = specifier.replace(/\\/g, '/');
  if (/(?:^|\/)src\/core(?:\/|$)/.test(normalized)) {
    return 'internal-core';
  }
  if (/http-client(?:[./]|$)/.test(normalized)) {
    return 'http-client';
  }
  return null;
}

/**
 * Find forbidden `vi.mock(...)` calls in a source file.
 * @param {string} source
 * @param {string} file
 */
export function findInternalCoreMocks(source, file) {
  const cleaned = stripCommentsPreservingLines(source);
  const violations = [];
  MOCK_CALL_RE.lastIndex = 0;

  let match;
  while ((match = MOCK_CALL_RE.exec(cleaned)) !== null) {
    const specifier = match[2];
    const kind = classifyMockSpecifier(specifier);
    if (!kind) continue;

    let line = 1;
    for (let i = 0; i < match.index; i += 1) {
      if (cleaned[i] === '\n') line += 1;
    }
    violations.push({ file, line, specifier, kind });
  }

  return violations;
}

function walkFiles(dir, predicate, results = []) {
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(abs, predicate, results);
    } else if (predicate(abs)) {
      results.push(abs);
    }
  }
  return results;
}

/**
 * Collect candidate plugin & service test files under `rootDir`.
 * @param {string} rootDir
 * @returns {string[]}
 */
export function collectTargetTestFiles(rootDir) {
  const files = [];

  const pluginsDir = path.join(rootDir, 'plugins');
  if (existsSync(pluginsDir)) {
    for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      const testsDir = path.join(pluginsDir, entry.name, 'tests');
      walkFiles(testsDir, (abs) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(abs) || path.basename(abs) === 'test-utils.ts', files);
    }
  }

  const servicesDir = path.join(rootDir, 'services');
  if (existsSync(servicesDir)) {
    for (const entry of readdirSync(servicesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      const srcDir = path.join(servicesDir, entry.name, 'src');
      walkFiles(
        srcDir,
        (abs) => {
          const rel = path.relative(srcDir, abs).replace(/\\/g, '/');
          return /(?:^|\/)__tests__\/.+\.test\.[cm]?[jt]sx?$/.test(rel);
        },
        files,
      );
    }
  }

  return files.sort();
}

/**
 * Scan workspace test files and summarize remaining violations per plugin/service.
 * @param {string} rootDir
 */
export function scanInternalCoreMocks(rootDir) {
  const absRoot = path.resolve(rootDir);
  const files = collectTargetTestFiles(absRoot);
  const violations = [];

  for (const absFile of files) {
    const relFile = path.relative(absRoot, absFile).replace(/\\/g, '/');
    const source = readFileSync(absFile, 'utf8');
    violations.push(...findInternalCoreMocks(source, relFile));
  }

  const byArea = {};
  for (const v of violations) {
    const parts = v.file.split('/');
    const area = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : v.file;
    byArea[area] = (byArea[area] ?? 0) + 1;
  }

  return { scannedFiles: files.length, violations, byArea };
}

function parseArgs(argv) {
  const opts = { root: process.cwd(), json: false, reportOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--report-only') {
      opts.reportOnly = true;
    } else if (arg === '--root' && argv[i + 1]) {
      opts.root = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return opts;
}

function main() {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  const hasRootFlag = argv.includes('--root');
  const hasResultFileEnv = Boolean(process.env[CHECK_RESULT_FILE_ENV]);
  let stdinText = '';
  if (!hasRootFlag && !process.stdin.isTTY && (hasResultFileEnv || (!opts.json && !opts.reportOnly))) {
    stdinText = readFileSync(0, 'utf8').trim();
    if (stdinText) {
      const input = JSON.parse(stdinText);
      const workspaceRoot = input.workspaceRoot ?? input.WorkspaceRoot;
      if (workspaceRoot) {
        opts.root = path.resolve(workspaceRoot);
      }
    }
  }
  const devkitMode = hasResultFileEnv || (Boolean(stdinText) && !hasRootFlag && !opts.json && !opts.reportOnly);
  const result = scanInternalCoreMocks(opts.root);

  if (devkitMode) {
    const issues = result.violations.map((v) => ({
      check: 'no-internal-core-mocks',
      severity: 'error',
      file: v.file,
      line: v.line,
      message: `Forbidden ${v.kind} mock: vi.mock('${v.specifier}')`,
    }));
    writeCheckResult(issues);
    if (issues.length > 0 && !opts.reportOnly) {
      process.exitCode = 1;
    }
    return;
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.violations.length === 0) {
    console.log(`check-no-internal-core-mocks: OK (${result.scannedFiles} files scanned, 0 violations)`);
  } else {
    console.log(`check-no-internal-core-mocks: ${result.violations.length} violation(s) across ${result.scannedFiles} files`);
    const summary = Object.entries(result.byArea)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([area, count]) => `  - ${area}: ${count}`);
    console.log('Summary by area:\n' + summary.join('\n'));
    for (const v of result.violations) {
      console.log(`  ${v.file}:${v.line} [${v.kind}] vi.mock('${v.specifier}')`);
    }
  }

  if (result.violations.length > 0 && !opts.reportOnly) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
