#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from './lib/check-result.mjs';

const CHECK_NAME = 'qa-release-truth';
const CASE_ID_RE = /^(?:S|PC)-\d{3}$/;
const FILENAME_PREFIX_RE = /^((?:S|PC)-\d{3})\b/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

function scalar(value) {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseFrontmatter(content) {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return null;
  const fields = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const idx = rawLine.indexOf(':');
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const value = scalar(rawLine.slice(idx + 1));
    fields[key] = value;
  }
  return fields;
}

function normalizeBaselineEntries(baselineRaw) {
  const entries = Array.isArray(baselineRaw?.entries) ? baselineRaw.entries : [];
  return entries
    .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
    .filter((id) => typeof id === 'string' && id.trim().length > 0);
}

export function checkQaReleaseTruth(root, baselineOverride) {
  const absoluteRoot = resolve(root);
  const scenariosDir = join(absoluteRoot, 'docs/qa/scenarios');
  const baselinePath = join(absoluteRoot, 'scripts/checks/qa-release-false-baseline.json');
  const baselineRaw = baselineOverride ?? (existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, 'utf8'))
    : { entries: [] });

  const baselineIds = normalizeBaselineEntries(baselineRaw);
  const baselineSet = new Set();
  const issues = [];

  for (const id of baselineIds) {
    if (baselineSet.has(id)) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: 'scripts/checks/qa-release-false-baseline.json',
        line: 1,
        message: `Duplicate qa-release-false-baseline entry "${id}".`,
      });
      continue;
    }
    baselineSet.add(id);
  }

  if (!existsSync(scenariosDir)) {
    return issues;
  }

  const p0ReleaseFalseIds = new Set();
  const scenarioFiles = readdirSync(scenariosDir)
    .filter((name) => name.endsWith('.md'))
    .sort();

  for (const name of scenarioFiles) {
    const absPath = join(scenariosDir, name);
    const relPath = relative(absoluteRoot, absPath).replaceAll('\\', '/');
    const content = readFileSync(absPath, 'utf8');
    const fm = parseFrontmatter(content);

    if (!fm) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: relPath,
        line: 1,
        message: `Scenario file ${name} is missing YAML frontmatter.`,
      });
      continue;
    }

    const id = fm.id ?? '';
    if (!CASE_ID_RE.test(id)) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: relPath,
        line: 1,
        message: `Scenario file ${name} has invalid or missing frontmatter id "${id}"; expected S-### or PC-###.`,
      });
      continue;
    }

    const prefixMatch = FILENAME_PREFIX_RE.exec(name);
    if (prefixMatch && prefixMatch[1] !== id) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: relPath,
        line: 1,
        message: `Scenario filename prefix "${prefixMatch[1]}" disagrees with frontmatter id "${id}".`,
      });
    }

    if (fm.release !== 'true' && fm.release !== 'false') {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: relPath,
        line: 1,
        message: `Scenario ${id} is missing explicit boolean frontmatter field "release: true|false".`,
      });
      continue;
    }

    if (fm.priority === 'P0' && fm.release === 'false') {
      p0ReleaseFalseIds.add(id);
      if (!baselineSet.has(id)) {
        issues.push({
          check: CHECK_NAME,
          severity: 'error',
          file: relPath,
          line: 1,
          message: `P0 product scenario ${id} is marked release: false. New P0 promises must set release: true and include real behavioral Journey coverage.`,
        });
      }
    }
  }

  for (const id of [...baselineSet].sort()) {
    if (!p0ReleaseFalseIds.has(id)) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: 'scripts/checks/qa-release-false-baseline.json',
        line: 1,
        message: `Stale qa-release-false-baseline entry "${id}"; remove it.`,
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
  const issues = checkQaReleaseTruth(root);
  writeCheckResult(issues);
  if (issues.some((issue) => issue.severity === 'error')) {
    process.exitCode = 1;
  }
}
