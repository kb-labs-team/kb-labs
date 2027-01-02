#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from './lib/check-result.mjs';

const CHECK_NAME = 'qa-release-truth';
const CASE_ID_RE = /^(?:S|PC)-\d{3}$/;
const FILENAME_PREFIX_RE = /^((?:S|PC)-\d{3})\b/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

function stripUnquotedYamlComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function scalar(value) {
  const trimmed = stripUnquotedYamlComment(value).trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isStrictNonDraftCi() {
  if (process.env.KB_DOCS_ALLOW_WIP_I18N === '1') return false;
  if (process.env.KB_DOCS_STRICT_I18N === '1') return true;
  if (process.env.GITHUB_EVENT_NAME === 'merge_group') return true;
  if (process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)) {
    try {
      const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      if (ev?.pull_request?.draft === true) return false;
      return true;
    } catch {
      return true;
    }
  }
  return process.env.CI === 'true';
}

function parseFrontmatter(content) {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return null;
  const fields = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (!rawLine.trim() || /^\s*#/.test(rawLine) || /^\s+-\s+/.test(rawLine)) continue;
    const idx = rawLine.indexOf(':');
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const rawVal = rawLine.slice(idx + 1);
    const value = scalar(rawVal);
    fields[key] = value;
    if (key === 'planned_steps') {
      const inline = stripUnquotedYamlComment(rawVal).trim().match(/^\[([^\]]*)\]$/);
      if (inline) {
        fields.__plannedStepsCount = inline[1].split(',').map(scalar).filter(Boolean).length;
      } else if (!value) {
        let count = 0;
        for (let j = i + 1; j < lines.length; j += 1) {
          if (!lines[j].trim() || /^\s*#/.test(lines[j])) continue;
          if (!/^\s+-\s+/.test(lines[j])) break;
          count += 1;
        }
        fields.__plannedStepsCount = count;
      } else {
        fields.__plannedStepsCount = 1;
      }
    }
  }
  return fields;
}

function normalizeBaselineEntries(baselineRaw) {
  const entries = Array.isArray(baselineRaw?.entries) ? baselineRaw.entries : [];
  return entries
    .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
    .filter((id) => typeof id === 'string' && id.trim().length > 0);
}

export function checkQaReleaseTruth(root, baselineOverride, docTargetsBaselineOverride) {
  const absoluteRoot = resolve(root);
  const scenariosDir = join(absoluteRoot, 'docs/qa/scenarios');
  const baselinePath = join(absoluteRoot, 'scripts/checks/qa-release-false-baseline.json');
  const docTargetsBaselinePath = join(absoluteRoot, 'scripts/checks/qa-missing-doc-targets-baseline.json');
  const baselineRaw = baselineOverride ?? (existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, 'utf8'))
    : { entries: [] });
  const enforceDocTargetsBaseline = docTargetsBaselineOverride !== undefined || existsSync(docTargetsBaselinePath);
  const docTargetsBaselineRaw = docTargetsBaselineOverride ?? (existsSync(docTargetsBaselinePath)
    ? JSON.parse(readFileSync(docTargetsBaselinePath, 'utf8'))
    : { entries: [] });

  const baselineIds = normalizeBaselineEntries(baselineRaw);
  const baselineSet = new Set();
  const docTargetsBaselineSet = new Set(normalizeBaselineEntries(docTargetsBaselineRaw));
  const missingDocTargetsIds = new Set();
  const strictCi = isStrictNonDraftCi();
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
  const seenScenarioIds = new Map();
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

    if (seenScenarioIds.has(id)) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: relPath,
        line: 1,
        message: `Duplicate scenario id "${id}" in ${relPath} (already declared in ${seenScenarioIds.get(id)}).`,
      });
    } else {
      seenScenarioIds.set(id, relPath);
    }

    if (!['P0', 'P1', 'P2'].includes(fm.priority ?? '')) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: relPath,
        line: 1,
        message: `Scenario ${id} has invalid or missing frontmatter priority "${fm.priority ?? ''}"; expected P0, P1, or P2.`,
      });
      continue;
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

    if (strictCi && fm.status === 'active' && (fm.__plannedStepsCount ?? 0) > 0) {
      issues.push({
        check: CHECK_NAME,
        severity: 'error',
        file: relPath,
        line: 1,
        message: `Active scenario ${id} still declares WIP planned_steps; finish implementation and remove planned_steps before Ready-for-Review / merge.`,
      });
    }

    if (enforceDocTargetsBaseline && (fm.status === 'active' || fm.status === 'planned')) {
      const hasDocTargets = Object.prototype.hasOwnProperty.call(fm, 'doc_targets');
      if (!hasDocTargets) {
        missingDocTargetsIds.add(id);
        if (!docTargetsBaselineSet.has(id)) {
          issues.push({
            check: CHECK_NAME,
            severity: 'error',
            file: relPath,
            line: 1,
            message: `Scenario ${id} is missing frontmatter "doc_targets" (declare canonical doc slugs/READMEs, or "doc_targets: []" for internal scenarios).`,
          });
        }
      }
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

  if (enforceDocTargetsBaseline) {
    for (const id of [...docTargetsBaselineSet].sort()) {
      if (!missingDocTargetsIds.has(id)) {
        issues.push({
          check: CHECK_NAME,
          severity: 'error',
          file: 'scripts/checks/qa-missing-doc-targets-baseline.json',
          line: 1,
          message: `Stale qa-missing-doc-targets-baseline entry "${id}" (scenario now declares doc_targets); remove it.`,
        });
      }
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
