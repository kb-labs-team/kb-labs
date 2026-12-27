#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from './lib/check-result.mjs';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.go']);

const SUPPRESSION_PATTERNS = [
  { token: 'eslint-disable', regex: /\beslint-disable(?:-next-line|-line)?\b/ },
  { token: '@ts-ignore', regex: /@ts-ignore\b/ },
  { token: '@ts-expect-error', regex: /@ts-expect-error\b/ },
  { token: 'studio-standards-ignore', regex: /\bstudio-standards-ignore\b/ },
  { token: 'i18n-ignore', regex: /\bi18n-ignore\b/ },
  { token: 'nosemgrep', regex: /\bnosemgrep\b/ },
  { token: '//nolint', regex: /\/\/\s*nolint\b/ },
];

const ADR_REASON_RE = /(?:--\s*|[(])ADR-\d{4}\s*:\s*\S.{9,}/;

function shouldSkipFile(file) {
  if (!CODE_EXTENSIONS.has(extname(file))) return true;
  if (/^scripts\/checks\/check-no-unapproved-ignores(?:\.test)?\.mjs$/.test(file)) return true;
  return false;
}

export function scanDiffForUnapprovedIgnores(diffText) {
  const issues = [];
  const lines = String(diffText ?? '').split(/\r?\n/);
  let currentFile = null;
  let currentLine = 0;

  for (const line of lines) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = null;
      } else {
        currentFile = target.startsWith('b/') ? target.slice(2) : target;
      }
      currentLine = 0;
      continue;
    }

    if (line.startsWith('@@ ')) {
      const match = /\+(\d+)(?:,\d+)?/.exec(line);
      currentLine = match ? Number(match[1]) : 0;
      continue;
    }

    if (!currentFile || shouldSkipFile(currentFile)) continue;

    if (line.startsWith('+') && !line.startsWith('+++ ')) {
      const content = line.slice(1);
      for (const { token, regex } of SUPPRESSION_PATTERNS) {
        if (regex.test(content) && !ADR_REASON_RE.test(content)) {
          issues.push({
            check: 'no-unapproved-ignores',
            severity: 'error',
            file: currentFile,
            line: currentLine || 1,
            message: `Unapproved lint/type suppression "${token}". Fix the underlying issue or cite "-- ADR-####: <reason>" inline.`,
          });
          break;
        }
      }
      currentLine += 1;
      continue;
    }

    if (!line.startsWith('-')) {
      currentLine += 1;
    }
  }

  return issues;
}

const GIT_DIFF_MAX_BUFFER = 64 * 1024 * 1024;

function tryGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: GIT_DIFF_MAX_BUFFER,
    }).trim();
  } catch {
    return '';
  }
}

export function readAddedDiff(cwd, base, execFn = execFileSync) {
  try {
    const diffText = execFn('git', ['diff', '-U0', '--no-color', '--diff-filter=AM', base], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: GIT_DIFF_MAX_BUFFER,
    });
    return { diffText, overflow: false };
  } catch (err) {
    if (err?.code === 'ENOBUFS' || err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { diffText: '', overflow: true };
    }
    return { diffText: '', overflow: false };
  }
}

export function resolveDiffBase(cwd = process.cwd()) {
  const configured = process.env.KB_DEVKIT_BASE_REF?.trim();
  if (configured) return configured;
  for (const candidate of ['origin/master', 'origin/main']) {
    const mergeBase = tryGit(cwd, ['merge-base', 'HEAD', candidate]);
    if (mergeBase) return mergeBase;
  }
  return null;
}

function main() {
  const cwd = process.cwd();
  const base = resolveDiffBase(cwd);
  if (!base) {
    writeCheckResult([]);
    return;
  }
  const { diffText, overflow } = readAddedDiff(cwd, base);
  const issues = overflow
    ? [
        {
          check: 'no-unapproved-ignores',
          severity: 'error',
          file: 'devkit.yaml',
          line: 1,
          message: 'git diff exceeded maxBuffer while scanning for unapproved suppressions.',
        },
      ]
    : scanDiffForUnapprovedIgnores(diffText);
  writeCheckResult(issues);
  if (!process.env.KB_DEVKIT_CHECK_RESULT_FILE && issues.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
