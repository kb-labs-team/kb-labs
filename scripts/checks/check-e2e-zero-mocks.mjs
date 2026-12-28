#!/usr/bin/env node
import { writeCheckResult } from './lib/check-result.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const SKIP_DIRS = new Set(['node_modules', 'report', 'test-results', 'dist', '.git']);

const ROUTE_MOCK_PATTERNS = [
  { rule: 'no-page-route', regex: /\bpage\.route\s*\(/g, label: 'page.route(' },
  { rule: 'no-context-route', regex: /\b(?:page\.context\(\)|context)\.route\s*\(/g, label: 'context.route(' },
  { rule: 'no-route-ws', regex: /\b(?:page|context|page\.context\(\))\.routeWebSocket\s*\(/g, label: 'routeWebSocket(' },
  { rule: 'no-module-mock', regex: /\b(?:vi|jest)\.mock\s*\(|\b(?:setupServer|setupWorker|nock)\s*\(/g, label: 'module/network mock(' },
];

const UI_EVAL_FETCH_MUTATION_RE = /\bpage\.evaluate\s*\([\s\S]{0,600}?\bfetch\s*\([\s\S]{0,400}?method\s*:\s*['"`](?:POST|PUT|PATCH|DELETE)['"`]/gi;
const GLOBAL_PATCH_PATTERNS = [
  {
    rule: 'no-global-transport-patch',
    regex: /\b(?:window|globalThis)\s*(?:\.\s*(?:EventSource|WebSocket)|\[\s*['"](?:EventSource|WebSocket)['"]\s*\])\s*=(?!=)|\bObject\.defineProperty\s*\(\s*(?:window|globalThis)\s*,\s*['"](?:EventSource|WebSocket)['"]/g,
    label: 'global EventSource/WebSocket override',
  },
  {
    rule: 'no-clipboard-patch',
    regex: /\bnavigator\s*(?:\.\s*clipboard|\[\s*['"]clipboard['"]\s*\])(?:\s*\.\s*\w+)?\s*=(?!=)|\bObject\.defineProperty\s*\(\s*(?:(?:window|globalThis)\s*\.\s*)?navigator\s*(?:,\s*['"]clipboard['"]|\.\s*clipboard\s*,)/g,
    label: 'navigator.clipboard override',
  },
];
const TRIVIAL_ASSERTION_RE = /\bexpect\s*\(\s*(true|false|0|1)\s*\)\s*\.toBe\s*\(\s*\1\s*\)/g;

export function stripComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < source.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        out += source[i];
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

export function scanE2EFile(source, relPath) {
  const code = stripComments(source);
  const routeMockLines = [];
  const uiEvalFetchLines = [];
  const globalPatchLines = [];
  const trivialAssertionLines = [];

  for (const { rule, regex, label } of ROUTE_MOCK_PATTERNS) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(code)) !== null) {
      routeMockLines.push({ line: lineAt(code, match.index), rule, label });
    }
  }

  for (const { rule, regex, label } of GLOBAL_PATCH_PATTERNS) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(code)) !== null) {
      globalPatchLines.push({ line: lineAt(code, match.index), rule, label });
    }
  }

  if (relPath.startsWith('e2e/studio/')) {
    UI_EVAL_FETCH_MUTATION_RE.lastIndex = 0;
    let match;
    while ((match = UI_EVAL_FETCH_MUTATION_RE.exec(code)) !== null) {
      uiEvalFetchLines.push({ line: lineAt(code, match.index), rule: 'no-ui-eval-fetch-mutation' });
    }
  }

  TRIVIAL_ASSERTION_RE.lastIndex = 0;
  let match;
  while ((match = TRIVIAL_ASSERTION_RE.exec(code)) !== null) {
    trivialAssertionLines.push({ line: lineAt(code, match.index), rule: 'no-trivial-assertion' });
  }

  return { routeMockLines, uiEvalFetchLines, globalPatchLines, trivialAssertionLines };
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name))) {
      out.push(fullPath);
    }
  }
  return out;
}

export function checkE2EZeroMocks(root, burnlistOverride) {
  const absoluteRoot = resolve(root);
  const scanRoots = [join(absoluteRoot, 'e2e'), join(absoluteRoot, 'tools/kb-journey')];
  const burnlistPath = join(absoluteRoot, 'scripts/checks/e2e-mock-burnlist.json');
  const burnlistRaw = burnlistOverride ?? (existsSync(burnlistPath)
    ? JSON.parse(readFileSync(burnlistPath, 'utf8'))
    : { entries: {} });
  const burnlistEntries = burnlistRaw.entries ?? {};

  const issues = [];
  const seenFiles = new Set();

  const allFiles = scanRoots.flatMap((dir) => walkFiles(dir)).sort();
  for (const absPath of allFiles) {
    const relPath = relative(absoluteRoot, absPath).replaceAll('\\', '/');
    if (relPath.endsWith('check-live-specs-unmocked.test.mjs')) continue;
    seenFiles.add(relPath);

    const { routeMockLines, uiEvalFetchLines, globalPatchLines, trivialAssertionLines } = scanE2EFile(
      readFileSync(absPath, 'utf8'),
      relPath,
    );

    const entry = burnlistEntries[relPath];
    const maxRouteMocks = entry?.maxRouteMocks ?? 0;
    const maxUiEvalFetch = entry?.maxUiEvalFetch ?? 0;
    const maxGlobalPatches = entry?.maxGlobalPatches ?? 0;

    for (const item of trivialAssertionLines) {
      issues.push({
        check: 'e2e-zero-mocks',
        severity: 'error',
        file: relPath,
        line: item.line,
        message: 'Trivial assertion (e.g. expect(true).toBe(true)) is forbidden in E2E tests.',
      });
    }

    if (routeMockLines.length > maxRouteMocks) {
      issues.push({
        check: 'e2e-zero-mocks',
        severity: 'error',
        file: relPath,
        line: routeMockLines[0].line,
        message: entry
          ? `Mock count increased from burnlist max ${maxRouteMocks} to ${routeMockLines.length}. Never add mocks in e2e/** (docs/standards/protective-testing-and-zero-mock-e2e.md).`
          : `Forbidden mock (${routeMockLines[0].label}) in e2e/** (${routeMockLines.length} hit(s)). E2E tests must run unmocked against real KB Labs services.`,
      });
    } else if (entry && routeMockLines.length < maxRouteMocks) {
      issues.push({
        check: 'e2e-zero-mocks',
        severity: 'error',
        file: 'scripts/checks/e2e-mock-burnlist.json',
        message: `Stale burnlist maxRouteMocks for ${relPath}: recorded ${maxRouteMocks}, actual ${routeMockLines.length}. Shrink or remove this entry so mocks cannot return.`,
      });
    }

    if (uiEvalFetchLines.length > maxUiEvalFetch) {
      issues.push({
        check: 'e2e-zero-mocks',
        severity: 'error',
        file: relPath,
        line: uiEvalFetchLines[0].line,
        message: entry
          ? `UI-action fetch() mutation bypass count increased from burnlist max ${maxUiEvalFetch} to ${uiEvalFetchLines.length}. Click the real UI button instead.`
          : `Forbidden page.evaluate(fetch(...)) mutation bypass in UI E2E (${uiEvalFetchLines.length} hit(s)). Trigger the action through the real DOM button/form instead.`,
      });
    } else if (entry && uiEvalFetchLines.length < maxUiEvalFetch) {
      issues.push({
        check: 'e2e-zero-mocks',
        severity: 'error',
        file: 'scripts/checks/e2e-mock-burnlist.json',
        message: `Stale burnlist maxUiEvalFetch for ${relPath}: recorded ${maxUiEvalFetch}, actual ${uiEvalFetchLines.length}. Shrink or remove this entry.`,
      });
    }

    if (globalPatchLines.length > maxGlobalPatches) {
      issues.push({
        check: 'e2e-zero-mocks',
        severity: 'error',
        file: relPath,
        line: globalPatchLines[0].line,
        message: entry
          ? `Global browser API patch count increased from burnlist max ${maxGlobalPatches} to ${globalPatchLines.length}. Never monkeypatch browser APIs in e2e/**.`
          : `Forbidden ${globalPatchLines[0].label} in e2e/** (${globalPatchLines.length} hit(s)). Use real browser transports/APIs instead.`,
      });
    } else if (entry && globalPatchLines.length < maxGlobalPatches) {
      issues.push({
        check: 'e2e-zero-mocks',
        severity: 'error',
        file: 'scripts/checks/e2e-mock-burnlist.json',
        message: `Stale burnlist maxGlobalPatches for ${relPath}: recorded ${maxGlobalPatches}, actual ${globalPatchLines.length}. Shrink or remove this entry.`,
      });
    }
  }

  for (const relPath of Object.keys(burnlistEntries).sort()) {
    if (!seenFiles.has(relPath)) {
      issues.push({
        check: 'e2e-zero-mocks',
        severity: 'error',
        file: 'scripts/checks/e2e-mock-burnlist.json',
        message: `Burnlist entry ${relPath} no longer exists under e2e/. Remove it.`,
      });
    }
  }

  return issues;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let root = process.cwd();
  const stdin = process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim();
  if (stdin) {
    const input = JSON.parse(stdin);
    root = input.workspaceRoot ?? input.WorkspaceRoot ?? root;
  }
  const issues = checkE2EZeroMocks(root);
  writeCheckResult(issues);
  if (issues.some((issue) => issue.severity === 'error')) {
    process.exitCode = 1;
  }
}
