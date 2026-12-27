#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { basename, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from './lib/check-result.mjs';

const CHECK_NAME = 'no-junk-filenames';
const GIT_DIFF_MAX_BUFFER = 64 * 1024 * 1024;
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.go']);
const FORBIDDEN_STEMS = new Set(['utils', 'util', 'helpers', 'helper', 'common', 'misc', 'shared']);

export function findJunkFilenameIssues(addedFiles) {
  const issues = [];
  for (const file of addedFiles) {
    const ext = extname(file).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) continue;
    let stem = basename(file, ext);
    stem = stem.replace(/\.(?:test|spec|d)$/i, '').toLowerCase();
    if (FORBIDDEN_STEMS.has(stem)) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file,
        line: 1,
        message: `Forbidden junk-drawer filename "${basename(file)}". Name the module after its concrete domain responsibility (e.g. path-containment.ts, renewal-schedule.ts).`,
      });
    }
  }
  return issues;
}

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

export function resolveDiffRef(cwd = process.cwd()) {
  const configured = process.env.KB_DEVKIT_BASE_REF?.trim();
  if (configured) {
    return configured.includes('..') ? configured : `${configured}...HEAD`;
  }
  for (const candidate of ['origin/master', 'origin/main']) {
    const mergeBase = tryGit(cwd, ['merge-base', 'HEAD', candidate]);
    if (mergeBase) return `${mergeBase}...HEAD`;
  }
  return null;
}

function main() {
  const cwd = process.cwd();
  const diffRef = resolveDiffRef(cwd);
  if (!diffRef) {
    writeCheckResult([]);
    return;
  }
  const out = tryGit(cwd, ['diff', '--diff-filter=A', '--name-only', diffRef]);
  const addedFiles = out ? out.split(/\r?\n/).filter(Boolean) : [];
  const issues = findJunkFilenameIssues(addedFiles);
  writeCheckResult(issues);
  if (!process.env.KB_DEVKIT_CHECK_RESULT_FILE && issues.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
