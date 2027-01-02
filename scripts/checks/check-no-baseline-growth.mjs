#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from './lib/check-result.mjs';

const CHECK_NAME = 'no-baseline-growth';
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const ADR_REASON_RE = /ADR-\d{4}\s*:\s*\S.{9,}/;

export const GUARDED_BASELINES = [
  '.kb/quality.json',
  'plugins/qa/src/core/cases/release-claim-baseline.json',
  'scripts/checks/boundary-exceptions.json',
  'scripts/checks/e2e-mock-burnlist.json',
  'scripts/checks/qa-missing-doc-targets-baseline.json',
  'scripts/checks/qa-release-false-baseline.json',
  'scripts/checks/studio-ui-kit-baseline.json',
  'scripts/checks/test-pyramid-baseline.json',
  'scripts/ci/devkit-baseline.json',
];

function issue(file, message) {
  return {
    check: CHECK_NAME,
    severity: 'error',
    file,
    line: 1,
    message,
    fix: 'Fix the underlying violation instead of growing a shrink-only baseline/exception file (or cite "ADR-####: <reason>" in approvedBy where supported).',
  };
}

function hasAdrApproval(entry) {
  return typeof entry?.approvedBy === 'string' && ADR_REASON_RE.test(entry.approvedBy);
}

export function compareGuardedBaseline(relPath, beforeObj, afterObj) {
  const issues = [];

  if (relPath === 'scripts/checks/boundary-exceptions.json') {
    const beforeSet = new Set(
      (beforeObj?.exceptions ?? []).map((e) => `${e.rule ?? ''}|${e.package ?? ''}|${e.target ?? ''}`),
    );
    for (const entry of afterObj?.exceptions ?? []) {
      const key = `${entry.rule ?? ''}|${entry.package ?? ''}|${entry.target ?? ''}`;
      if (!beforeSet.has(key) && !hasAdrApproval(entry)) {
        issues.push(issue(relPath, `New boundary exception added without ADR approval: ${key}`));
      }
    }
    return issues;
  }

  if (relPath === 'scripts/checks/e2e-mock-burnlist.json' || relPath === 'scripts/checks/studio-ui-kit-baseline.json') {
    const beforeEntries = beforeObj?.entries ?? {};
    const afterEntries = afterObj?.entries ?? {};
    for (const [fileKey, afterCounts] of Object.entries(afterEntries)) {
      const beforeCounts = beforeEntries[fileKey];
      if (!beforeCounts) {
        if (!hasAdrApproval(afterCounts)) {
          issues.push(issue(relPath, `New baseline/burnlist entry added for "${fileKey}".`));
        }
        continue;
      }
      for (const [metric, afterVal] of Object.entries(afterCounts)) {
        if (typeof afterVal !== 'number') continue;
        const beforeVal = typeof beforeCounts[metric] === 'number' ? beforeCounts[metric] : 0;
        if (afterVal > beforeVal && !hasAdrApproval(afterCounts)) {
          issues.push(issue(relPath, `Baseline metric "${metric}" for "${fileKey}" increased (${beforeVal} -> ${afterVal}).`));
        }
      }
    }
    return issues;
  }

  if (relPath === 'scripts/checks/test-pyramid-baseline.json') {
    const beforeEntries = beforeObj?.entries ?? {};
    const afterEntries = afterObj?.entries ?? {};
    for (const [pluginKey, afterList] of Object.entries(afterEntries)) {
      const beforeList = beforeEntries[pluginKey];
      if (!Array.isArray(beforeList)) {
        issues.push(issue(relPath, `New plugin baseline entry added for "${pluginKey}".`));
        continue;
      }
      const beforeSet = new Set(beforeList);
      for (const cmd of afterList ?? []) {
        if (!beforeSet.has(cmd)) {
          issues.push(issue(relPath, `New uncovered command "${cmd}" added to baseline for "${pluginKey}".`));
        }
      }
    }
    return issues;
  }

  if (relPath === 'scripts/checks/qa-missing-doc-targets-baseline.json') {
    const idOf = (entry) => (typeof entry === 'string' ? entry : entry?.id);
    const beforeSet = new Set((beforeObj?.entries ?? []).map(idOf).filter(Boolean));
    for (const entry of afterObj?.entries ?? []) {
      const id = idOf(entry);
      if (!id) continue;
      if (!beforeSet.has(id)) {
        issues.push(issue(relPath, `New scenario without doc_targets added to qa-missing-doc-targets-baseline.json (unconditionally shrink-only): "${id}".`));
      }
    }
    return issues;
  }

  if (relPath === 'scripts/checks/qa-release-false-baseline.json') {
    const idOf = (entry) => (typeof entry === 'string' ? entry : entry?.id);
    const beforeSet = new Set((beforeObj?.entries ?? []).map(idOf).filter(Boolean));
    for (const entry of afterObj?.entries ?? []) {
      const id = idOf(entry);
      if (!id) continue;
      if (!beforeSet.has(id)) {
        issues.push(issue(relPath, `New P0 release:false scenario added to qa-release-false-baseline.json (unconditionally shrink-only): "${id}".`));
      }
    }
    return issues;
  }

  if (relPath === 'plugins/qa/src/core/cases/release-claim-baseline.json') {
    const idOf = (entry) => (typeof entry === 'string' ? entry : entry?.id);
    const beforeSet = new Set((beforeObj?.entries ?? []).map(idOf).filter(Boolean));
    for (const entry of afterObj?.entries ?? []) {
      const id = idOf(entry);
      if (!id) continue;
      if (!beforeSet.has(id)) {
        issues.push(issue(relPath, `New step added to release-claim-baseline.json (unconditionally shrink-only): "${id}".`));
      }
    }
    return issues;
  }

  if (relPath === 'scripts/ci/devkit-baseline.json') {
    const beforeCounts = new Map();
    for (const row of beforeObj?.findings ?? []) {
      const key = JSON.stringify(row);
      beforeCounts.set(key, (beforeCounts.get(key) ?? 0) + 1);
    }
    for (const row of afterObj?.findings ?? []) {
      const key = JSON.stringify(row);
      const remaining = beforeCounts.get(key) ?? 0;
      if (remaining > 0) {
        beforeCounts.set(key, remaining - 1);
      } else {
        issues.push(issue(relPath, `New finding added to devkit-baseline.json: ${row.filter(Boolean).join(' | ')}`));
      }
    }
    return issues;
  }

  if (relPath === '.kb/quality.json') {
    const beforeRatchets = beforeObj?.ratchets ?? {};
    const afterRatchets = afterObj?.ratchets ?? {};
    for (const [standardId, afterRatchet] of Object.entries(afterRatchets)) {
      const beforeRatchet = beforeRatchets[standardId];
      if (!beforeRatchet) {
        // First-time debt ceiling freeze for a newly ratcheted standard is allowed.
        continue;
      }
      const approved = typeof afterRatchet?.reason === 'string' && ADR_REASON_RE.test(afterRatchet.reason);
      if (
        typeof afterRatchet?.ceilingTotal === 'number' &&
        typeof beforeRatchet?.ceilingTotal === 'number' &&
        afterRatchet.ceilingTotal > beforeRatchet.ceilingTotal &&
        !approved
      ) {
        issues.push(
          issue(
            relPath,
            `Quality debt ceiling "${standardId}" ceilingTotal increased (${beforeRatchet.ceilingTotal} -> ${afterRatchet.ceilingTotal}).`,
          ),
        );
      }
      const beforeEntries = beforeRatchet?.entries ?? {};
      const afterEntries = afterRatchet?.entries ?? {};
      for (const [entryPath, afterCount] of Object.entries(afterEntries)) {
        if (typeof afterCount !== 'number') continue;
        const beforeCount = beforeEntries[entryPath];
        if (typeof beforeCount !== 'number') {
          if (!approved) {
            issues.push(
              issue(relPath, `New path "${entryPath}" added to existing quality debt ceiling "${standardId}".`),
            );
          }
          continue;
        }
        if (afterCount > beforeCount && !approved) {
          issues.push(
            issue(
              relPath,
              `Quality debt ceiling "${standardId}" count for "${entryPath}" increased (${beforeCount} -> ${afterCount}).`,
            ),
          );
        }
      }
    }
    return issues;
  }

  return issues;
}

function tryGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch {
    return null;
  }
}

export function resolveBaseCommit(cwd = process.cwd()) {
  const configured = process.env.KB_DEVKIT_BASE_REF?.trim();
  if (configured) {
    if (configured.includes('...')) return configured.split('...')[0];
    if (configured.includes('..')) return configured.split('..')[0];
    return configured;
  }
  for (const candidate of ['origin/master', 'origin/main']) {
    const mergeBase = tryGit(cwd, ['merge-base', 'HEAD', candidate])?.trim();
    if (mergeBase) return mergeBase;
  }
  return null;
}

function main() {
  const cwd = process.cwd();
  const baseCommit = resolveBaseCommit(cwd);
  if (!baseCommit) {
    writeCheckResult([]);
    return;
  }

  const issues = [];
  for (const relPath of GUARDED_BASELINES) {
    const fullPath = join(cwd, relPath);
    if (!existsSync(fullPath)) continue;
    const beforeText = tryGit(cwd, ['show', `${baseCommit}:${relPath}`]);
    if (beforeText === null) {
      // File did not exist at base commit (initial introduction of a shrink-only baseline).
      continue;
    }
    const afterText = readFileSync(fullPath, 'utf8');
    const beforeObj = JSON.parse(beforeText);
    const afterObj = JSON.parse(afterText);
    issues.push(...compareGuardedBaseline(relPath, beforeObj, afterObj));
  }

  writeCheckResult(issues);
  if (!process.env.KB_DEVKIT_CHECK_RESULT_FILE && issues.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
