#!/usr/bin/env node
/**
 * docs-case-sync.mjs — Case-First documentation truth ledger & caseRefs synchronizer.
 *
 * Bridges product scenarios in `docs/qa/scenarios/*.md` (`S-###` and `PC-###`)
 * to `sites/web/apps/docs` pages and published package/internal docs without
 * Merge-Queue hash collisions:
 *
 *   - Default / `--check`: verifies `generated/doc-case-ledger.json` matches live
 *     scenario step expectations (excluding `planned_steps`), verifies zero drift
 *     between scenario `doc_targets`, `sitemap.config.json#caseRefs`, and MDX
 *     frontmatter `caseRefs`, and rejects `historical` or `draft` case references.
 *   - `--write`: reconciles `caseRefs` across `sitemap.config.json` and MDX frontmatter
 *     from scenario `doc_targets` + existing `caseRefs` and writes line-sorted
 *     `generated/doc-case-ledger.json`.
 *   - `--ack-ru <slug>`: updates `sourceHash` in `content/ru/<slug>.mdx` after a
 *     non-semantic formatting/typo edit in `content/en/<slug>.mdx`.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCheckResult } from '../../../../../scripts/checks/lib/check-result.mjs';
import { computeSourceHash } from '../lib/expand-doc-sources.mjs';

const CASE_ID_RE = /^(?:S|PC)-\d{3}$/;
const CASE_REF_RE = /^((?:S|PC)-\d{3})(?:\.\d+)?(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?$/;
const FILENAME_PREFIX_RE = /^((?:S|PC)-\d{3})(?:-(.+))?\.md$/;
const STEP_ID_RE = /^((?:S|PC)-\d{3})\.(\d+)$/;
const DOC_TARGET_RE = /^(?:(?:use|deploy|build|architecture|reference)(?:\/(?:index|[a-z0-9]+(?:-[a-z0-9]+)*))?|(?:plugins|adapters)\/[a-z0-9]+(?:-[a-z0-9]+)*\/README\.md|services\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?\/README\.md|docs\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.md)$/;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultDocsDir = path.resolve(scriptDir, '..');
const defaultRepoRoot = path.resolve(defaultDocsDir, '../../../..');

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

function parseScalar(raw) {
  const trimmed = stripUnquotedYamlComment(String(raw ?? '')).trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlStringScalar(raw) {
  const trimmed = stripUnquotedYamlComment(String(raw ?? '')).trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseMdxFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { data: {}, content: raw };
  const fm = match[1] ?? '';
  const content = raw.slice(match[0].length);
  const lines = fm.split(/\r?\n/);
  const data = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const keyMatch = line.match(/^(title|description|caseRefs):\s*(.*)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    const rest = keyMatch[2] ?? '';

    if (key === 'caseRefs') {
      data.caseRefs = parseList(rest, lines, i + 1);
      continue;
    }

    const trimmedRest = stripUnquotedYamlComment(rest).trim();
    if (/^[>|][-+]?$/.test(trimmedRest)) {
      const folded = trimmedRest.startsWith('>');
      const blockLines = [];
      let baseIndent = null;
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j] ?? '';
        if (nextLine.trim() === '') {
          blockLines.push('');
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        const indent = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i = j;
      }
      const joined = folded
        ? blockLines.map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n').trimEnd();
      data[key] = joined;
      continue;
    }

    data[key] = parseYamlStringScalar(rest);
  }

  return { data, content };
}

function parseList(rawValue, lines, startLine, onInvalidScalar) {
  if (rawValue === undefined) return undefined;
  const cleaned = stripUnquotedYamlComment(rawValue).trim();
  const inline = cleaned.match(/^\[([^\]]*)\]$/);
  if (inline) {
    return (inline[1] ?? '').split(',').map(parseScalar).filter(Boolean);
  }
  if (cleaned.length > 0) {
    onInvalidScalar?.();
    return [];
  }
  const items = [];
  for (let idx = startLine; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? '';
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (!/^\s+-\s+/.test(line)) break;
    items.push(parseScalar(line.replace(/^\s+-\s+/, '')));
  }
  return items;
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

function splitMarkdownTableCells(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return [];
  const cells = [];
  let current = '';
  let inCode = false;
  let codeFenceLen = 0;
  let index = 1;
  while (index < trimmed.length) {
    const ch = trimmed[index];
    if (ch === '\\' && index + 1 < trimmed.length) {
      const next = trimmed[index + 1];
      if (next === '|' || (!inCode && next === '\\')) {
        current += next;
        index += 2;
        continue;
      }
    }
    if (ch === '`') {
      let run = 1;
      while (index + run < trimmed.length && trimmed[index + run] === '`') run += 1;
      if (!inCode) {
        inCode = true;
        codeFenceLen = run;
      } else if (run === codeFenceLen) {
        inCode = false;
        codeFenceLen = 0;
      }
      current += trimmed.slice(index, index + run);
      index += run;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      index += 1;
      continue;
    }
    current += ch;
    index += 1;
  }
  if (current.trim().length > 0) cells.push(current.trim());
  return cells;
}

function normalizeExpectationText(action, expected) {
  return `${String(action).trim().replace(/\s+/g, ' ')} => ${String(expected).trim().replace(/\s+/g, ' ')}`;
}

export function parseScenarioFile(filePath, relFile = filePath) {
  const source = readFileSync(filePath, 'utf8');
  const lines = source.split(/\r?\n/);
  if (lines[0] !== '---') return null;
  const close = lines.indexOf('---', 1);
  if (close < 0) return null;

  const fields = new Map();
  const parseErrors = [];
  for (let i = 1; i < close; i += 1) {
    const line = lines[i] ?? '';
    if (!line.trim() || /^\s*#/.test(line) || /^\s+-\s+/.test(line)) continue;
    const m = line.match(/^([a-zA-Z][\w-]*):(?:\s*(.*))?$/);
    if (m) fields.set(m[1], { value: m[2] ?? '', line: i + 1 });
  }

  const id = parseScalar(fields.get('id')?.value ?? '');
  if (!CASE_ID_RE.test(id)) return null;
  const status = parseScalar(fields.get('status')?.value ?? '');
  const scope = fields.has('scope') ? parseScalar(fields.get('scope')?.value ?? '') : undefined;
  const supersededBy = fields.has('superseded_by') ? parseScalar(fields.get('superseded_by')?.value ?? '') : undefined;
  const docTargets = fields.has('doc_targets')
    ? parseList(fields.get('doc_targets').value, lines, fields.get('doc_targets').line, () => {
        parseErrors.push('Invalid YAML list syntax for "doc_targets"; expected [item] or "- item" block list');
      })
    : undefined;
  const plannedStepsList = fields.has('planned_steps')
    ? parseList(fields.get('planned_steps').value, lines, fields.get('planned_steps').line, () => {
        parseErrors.push('Invalid YAML list syntax for "planned_steps"; expected [S-###.n] or "- S-###.n" block list');
      })
    : [];
  const plannedSteps = new Set(plannedStepsList);

  const steps = [];
  let inSteps = false;
  for (let i = close + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^##\s+Steps\s*$/.test(line)) {
      inSteps = true;
      continue;
    }
    if (inSteps && /^##\s+/.test(line)) break;
    if (!inSteps || !/^\s*\|/.test(line) || /^\s*\|\s*[-:| ]+\|?\s*$/.test(line)) continue;
    const cells = splitMarkdownTableCells(line);
    if (cells.length < 3 || cells[0] === '#') continue;
    const stepId = cells[0] ?? '';
    const parsed = STEP_ID_RE.exec(stepId);
    if (!parsed || parsed[1] !== id) continue;
    steps.push({
      id: stepId,
      action: cells[1] ?? '',
      expected: cells[2] ?? '',
      planned: plannedSteps.has(stepId),
    });
  }

  const baseName = path.basename(filePath);
  const prefixMatch = FILENAME_PREFIX_RE.exec(baseName);
  const filenamePrefixId = prefixMatch?.[1] ?? null;
  const topicSlug = prefixMatch?.[2]
    ? prefixMatch[2]
    : baseName.replace(/\.md$/, '').replace(/^((?:S|PC)-\d{3})-/, '');

  return {
    id,
    filenamePrefixId,
    topicSlug,
    status,
    scope,
    supersededBy: supersededBy || undefined,
    docTargets,
    plannedSteps: plannedStepsList,
    parseErrors,
    steps,
    file: relFile,
  };
}

export function computeScenarioDocDigest(scenario) {
  const activeSteps = scenario.steps
    .filter((step) => !step.planned)
    .map((step) => ({
      id: step.id,
      norm: normalizeExpectationText(step.action, step.expected),
    }));
  const payload = JSON.stringify({
    id: scenario.id,
    steps: activeSteps,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 20);
}

export function formatLedgerEntry(scenario) {
  return `${scenario.topicSlug}@${computeScenarioDocDigest(scenario)}`;
}

function parseLedgerEntry(raw) {
  const str = String(raw ?? '');
  const atIdx = str.lastIndexOf('@');
  if (atIdx <= 0) return null;
  return { topicSlug: str.slice(0, atIdx), digest: str.slice(atIdx + 1) };
}

function parseCaseRef(raw) {
  const trimmed = String(raw ?? '').trim();
  const match = CASE_REF_RE.exec(trimmed);
  if (match) {
    return { id: match[1], expectedTopic: match[2] ?? null };
  }
  return { id: trimmed.split('.')[0], expectedTopic: null };
}

function normalizeCaseId(raw) {
  return parseCaseRef(raw).id;
}

function replaceFrontmatterCaseRefs(rawMdx, orderedCaseRefs) {
  const match = rawMdx.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return rawMdx;
  const fmLines = match[1].split(/\r?\n/);
  const formatted = `caseRefs: [${orderedCaseRefs.map((id) => `"${id}"`).join(', ')}]`;
  const nextLines = [];
  let replaced = false;
  let i = 0;
  while (i < fmLines.length) {
    const line = fmLines[i];
    if (/^caseRefs:(?:\s*.*)?$/.test(line)) {
      if (!replaced) {
        nextLines.push(formatted);
        replaced = true;
      }
      i += 1;
      while (i < fmLines.length && (/^\s+-\s+/.test(fmLines[i]) || (!fmLines[i].trim() && i + 1 < fmLines.length && /^\s+-\s+/.test(fmLines[i + 1])))) {
        i += 1;
      }
      continue;
    }
    nextLines.push(line);
    i += 1;
  }
  if (!replaced) nextLines.push(formatted);
  return `---\n${nextLines.join('\n')}\n---${rawMdx.slice(match[0].length)}`;
}

function resolveMdxFile(docsDir, locale, slug) {
  const direct = path.join(docsDir, 'content', locale, `${slug}.mdx`);
  if (existsSync(direct)) return direct;
  const asIndex = path.join(docsDir, 'content', locale, slug, 'index.mdx');
  if (existsSync(asIndex)) return asIndex;
  return null;
}

export function runDocsCaseSync({
  repoRoot = defaultRepoRoot,
  docsDir = defaultDocsDir,
  write = false,
  allowRebind = false,
} = {}) {
  const scenariosDir = path.join(repoRoot, 'docs/qa/scenarios');
  const sitemapPath = path.join(docsDir, 'sitemap.config.json');
  const ledgerPath = path.join(docsDir, 'generated/doc-case-ledger.json');
  const issues = [];
  const migrations = [];

  if (!existsSync(sitemapPath)) {
    return { ok: false, issues: [{ file: 'sites/web/apps/docs/sitemap.config.json', message: 'sitemap.config.json not found' }] };
  }
  if (!existsSync(scenariosDir)) {
    return { ok: false, issues: [{ file: 'docs/qa/scenarios', message: 'docs/qa/scenarios directory not found' }] };
  }

  let previousEntries = {};
  if (existsSync(ledgerPath)) {
    try {
      previousEntries = JSON.parse(readFileSync(ledgerPath, 'utf8')).entries ?? {};
    } catch {
      previousEntries = {};
    }
  }

  const scenariosById = new Map();
  const liveScenariosByTopic = new Map();
  for (const entry of readdirSync(scenariosDir).sort()) {
    if (!entry.endsWith('.md')) continue;
    const fullPath = path.join(scenariosDir, entry);
    const relPath = `docs/qa/scenarios/${entry}`;
    const parsed = parseScenarioFile(fullPath, relPath);
    if (!parsed) continue;
    for (const err of parsed.parseErrors ?? []) {
      issues.push({ file: relPath, message: err });
    }
    if (!write && isStrictNonDraftCi() && parsed.status === 'active' && (parsed.plannedSteps?.length ?? 0) > 0) {
      issues.push({
        file: relPath,
        message: `Active scenario "${parsed.id}" still has WIP planned_steps [${parsed.plannedSteps.join(', ')}]; finish implementation and remove planned_steps before Ready-for-Review / merge`,
      });
    }
    if (parsed.filenamePrefixId && parsed.filenamePrefixId !== parsed.id) {
      issues.push({
        file: relPath,
        message: `Scenario filename prefix "${parsed.filenamePrefixId}" disagrees with frontmatter id "${parsed.id}"`,
      });
      continue;
    }
    if (scenariosById.has(parsed.id)) {
      issues.push({
        file: relPath,
        message: `Duplicate scenario ID "${parsed.id}" in ${relPath} and ${scenariosById.get(parsed.id).file}`,
      });
      continue;
    }
    scenariosById.set(parsed.id, parsed);
    if (parsed.status !== 'historical' && parsed.status !== 'draft') {
      const listForTopic = liveScenariosByTopic.get(parsed.topicSlug) ?? [];
      listForTopic.push(parsed);
      liveScenariosByTopic.set(parsed.topicSlug, listForTopic);
    }
  }

  const sitemapRaw = readFileSync(sitemapPath, 'utf8');
  const sitemap = JSON.parse(sitemapRaw);
  const sitemapPages = new Map();
  for (const section of sitemap.sections ?? []) {
    for (const page of section.pages ?? []) {
      sitemapPages.set(page.slug, page);
    }
    for (const sub of section.subsections ?? []) {
      for (const page of sub.pages ?? []) {
        sitemapPages.set(page.slug, page);
      }
    }
  }

  function normalizeDocSlugTarget(target) {
    if (sitemapPages.has(target)) return target;
    if (sitemapPages.has(`${target}/index`)) return `${target}/index`;
    return target;
  }

  // Pair accumulator: docTarget -> Set<caseId>
  const bindings = new Map();
  const reportedHijacks = new Set();
  const seenMigrations = new Set();
  function bind(docTarget, rawCaseRef, sourceFile, { fromUpstreamDocTargets = false } = {}) {
    const { id: rawCaseId, expectedTopic } = parseCaseRef(rawCaseRef);
    if (!rawCaseId) return null;
    const normalizedTarget = normalizeDocSlugTarget(docTarget);
    let scenario = scenariosById.get(rawCaseId);
    if (!scenario) {
      issues.push({ file: sourceFile, message: `References unknown scenario "${rawCaseRef}"` });
      return null;
    }

    // Optional explicit topic-slug assertion in caseRefs (e.g. "S-495-quotas-alerts")
    if (expectedTopic && scenario.topicSlug !== expectedTopic) {
      issues.push({
        file: sourceFile,
        message: `Case ID mismatch on "${normalizedTarget}": ref "${rawCaseRef}" expects topic "${expectedTopic}", but ${scenario.id} is "${scenario.topicSlug}" (${scenario.file})`,
      });
      return null;
    }

    // Anti-hijack guard 1: Ledger topic-slug continuity across rebases & S-### renumberings
    if (!fromUpstreamDocTargets && !allowRebind) {
      const prevRaw = previousEntries[`${normalizedTarget}::${scenario.id}`];
      const prev = prevRaw ? parseLedgerEntry(prevRaw) : null;
      const explicitlyTargetedByCurrent = Array.isArray(scenario.docTargets)
        && scenario.docTargets.map(normalizeDocSlugTarget).includes(normalizedTarget);

      if (prev?.topicSlug && prev.topicSlug !== scenario.topicSlug && !explicitlyTargetedByCurrent) {
        const candidates = liveScenariosByTopic.get(prev.topicSlug) ?? [];
        const renumbered = candidates.length === 1 ? candidates[0] : null;
        if (write && renumbered) {
          const migKey = `${normalizedTarget}::${scenario.id}->${renumbered.id}`;
          if (!seenMigrations.has(migKey)) {
            seenMigrations.add(migKey);
            migrations.push({
              docTarget: normalizedTarget,
              fromId: scenario.id,
              toId: renumbered.id,
              topicSlug: prev.topicSlug,
              hijackerFile: scenario.file,
            });
          }
          scenario = renumbered;
        } else {
          const hijackKey = `${normalizedTarget}::${scenario.id}`;
          if (!reportedHijacks.has(hijackKey)) {
            reportedHijacks.add(hijackKey);
            const hint = renumbered
              ? ` (now renumbered to ${renumbered.id} in ${renumbered.file}; run "pnpm --filter @kb-labs/docs-site docs:case-sync" to migrate caseRefs)`
              : ' (pass --allow-rebind if rebinding to the new feature case is intentional)';
            issues.push({
              file: sourceFile,
              message: `Case ID collision/hijack on "${normalizedTarget}": ${scenario.id} was pinned to topic "${prev.topicSlug}", but ${scenario.id} is now "${scenario.topicSlug}" (${scenario.file})${hint}`,
            });
          }
          return null;
        }
      }
    }

    // Anti-hijack guard 2: Closed bidirectional doc_targets check (protects even before first ledger exists)
    if (!fromUpstreamDocTargets && Array.isArray(scenario.docTargets)) {
      const normalizedAllowed = scenario.docTargets.map(normalizeDocSlugTarget);
      if (!normalizedAllowed.includes(normalizedTarget)) {
        const prevRaw = previousEntries[`${normalizedTarget}::${scenario.id}`];
        const prev = prevRaw ? parseLedgerEntry(prevRaw) : null;
        // Legitimate target removal: this exact topicSlug was previously bound here, and the author removed this slug from scenario.docTargets
        if (write && prev?.topicSlug === scenario.topicSlug) {
          return null;
        }
        const hijackKey = `closed::${normalizedTarget}::${scenario.id}`;
        if (!reportedHijacks.has(hijackKey)) {
          reportedHijacks.add(hijackKey);
          const declared = scenario.docTargets.length > 0 ? `[${scenario.docTargets.join(', ')}]` : '[]';
          issues.push({
            file: sourceFile,
            message: `Scenario ${scenario.id} (${scenario.file}) declares explicit doc_targets ${declared}, which does not include "${normalizedTarget}". Check for an S-### ID collision or add "${normalizedTarget}" to ${scenario.file} doc_targets`,
          });
        }
        return null;
      }
    }

    if (scenario.status === 'historical') {
      const hint = scenario.supersededBy ? ` (use superseding case "${scenario.supersededBy}")` : '';
      issues.push({ file: sourceFile, message: `References historical scenario "${scenario.id}"${hint}` });
      return null;
    }
    if (scenario.status === 'draft') {
      issues.push({ file: sourceFile, message: `References draft scenario "${scenario.id}" in live documentation` });
      return null;
    }
    if (!bindings.has(normalizedTarget)) bindings.set(normalizedTarget, new Set());
    bindings.get(normalizedTarget).add(scenario.id);
    return scenario.id;
  }

  // 1. Bindings declared upstream in scenarios (`doc_targets`)
  for (const scenario of scenariosById.values()) {
    if (!scenario.docTargets) continue;
    if (scenario.status === 'historical' && scenario.docTargets.length > 0) {
      issues.push({ file: scenario.file, message: `Historical scenario "${scenario.id}" must not declare doc_targets` });
      continue;
    }
    for (const rawTarget of scenario.docTargets) {
      if (!DOC_TARGET_RE.test(rawTarget) || rawTarget.includes('..')) {
        issues.push({ file: scenario.file, message: `Invalid doc_targets entry "${rawTarget}"` });
        continue;
      }
      const target = normalizeDocSlugTarget(rawTarget);
      if (sitemapPages.has(target)) {
        bind(target, scenario.id, scenario.file, { fromUpstreamDocTargets: true });
      } else if (
        rawTarget.startsWith('plugins/')
        || rawTarget.startsWith('adapters/')
        || rawTarget.startsWith('services/')
      ) {
        const pkgDir = path.dirname(path.join(repoRoot, rawTarget));
        const pkgJsonPath = path.join(pkgDir, 'package.json');
        if (!existsSync(path.join(repoRoot, rawTarget))) {
          issues.push({ file: scenario.file, message: `doc_targets README "${rawTarget}" does not exist` });
          continue;
        }
        if (existsSync(pkgJsonPath)) {
          const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
          if (pkgJson.private === true) {
            issues.push({ file: scenario.file, message: `doc_targets README "${rawTarget}" belongs to a private package` });
            continue;
          }
        }
        bind(rawTarget, scenario.id, scenario.file, { fromUpstreamDocTargets: true });
      } else if (rawTarget.startsWith('docs/')) {
        if (!existsSync(path.join(repoRoot, rawTarget))) {
          issues.push({ file: scenario.file, message: `doc_targets doc "${rawTarget}" does not exist` });
          continue;
        }
        bind(rawTarget, scenario.id, scenario.file, { fromUpstreamDocTargets: true });
      } else {
        issues.push({ file: scenario.file, message: `doc_targets slug "${rawTarget}" is not in sitemap.config.json` });
      }
    }
  }

  // 2. Bindings from sitemap.config.json and EN/RU MDX frontmatter
  for (const [slug, page] of sitemapPages.entries()) {
    const rawSitemapRefs = (page.caseRefs ?? []).map((r) => String(r ?? '').trim()).filter(Boolean);
    const sitemapRefs = [];
    for (const ref of rawSitemapRefs) {
      const resolvedId = bind(slug, ref, `sites/web/apps/docs/sitemap.config.json#${slug}`);
      sitemapRefs.push(resolvedId ?? normalizeCaseId(ref));
    }

    const enFile = resolveMdxFile(docsDir, 'en', slug);
    let enRefs = [];
    if (enFile) {
      const parsedEn = parseMdxFrontmatter(readFileSync(enFile, 'utf8'));
      const rawEnRefs = (parsedEn.data.caseRefs ?? []).map((r) => String(r ?? '').trim()).filter(Boolean);
      for (const ref of rawEnRefs) {
        const resolvedId = bind(slug, ref, path.relative(repoRoot, enFile).split(path.sep).join('/'));
        enRefs.push(resolvedId ?? normalizeCaseId(ref));
      }
    }

    const canonicalList = [...(bindings.get(slug) ?? [])];
    // Preserve stable human order where possible, appending new upstream bindings deterministically
    const ordered = [];
    for (const id of [...sitemapRefs, ...enRefs, ...canonicalList.sort()]) {
      if (bindings.get(slug)?.has(id) && !ordered.includes(id)) ordered.push(id);
    }

    if (write) {
      page.caseRefs = ordered;
      for (const locale of ['en', 'ru']) {
        const mdxFile = resolveMdxFile(docsDir, locale, slug);
        if (!mdxFile) continue;
        const rawMdx = readFileSync(mdxFile, 'utf8');
        const parsedMdx = parseMdxFrontmatter(rawMdx);
        if (parsedMdx.data.caseRefs !== undefined || ordered.length > 0) {
          const updated = replaceFrontmatterCaseRefs(rawMdx, ordered);
          if (updated !== rawMdx) writeFileSync(mdxFile, updated);
        }
      }
    } else {
      const sSorted = [...new Set(sitemapRefs)].sort();
      const cSorted = [...ordered].sort();
      if (JSON.stringify(sSorted) !== JSON.stringify(cSorted)) {
        issues.push({
          file: `sites/web/apps/docs/sitemap.config.json#${slug}`,
          message: `caseRefs drift on "${slug}": sitemap has [${sSorted.join(', ')}], expected [${cSorted.join(', ')}]. Run "pnpm --filter @kb-labs/docs-site docs:case-sync"`,
        });
      }
      if (enFile) {
        const eSorted = [...new Set(enRefs)].sort();
        if (JSON.stringify(eSorted) !== JSON.stringify(cSorted)) {
          issues.push({
            file: path.relative(repoRoot, enFile).split(path.sep).join('/'),
            message: `MDX frontmatter caseRefs [${eSorted.join(', ')}] out of sync with canonical [${cSorted.join(', ')}]. Run "pnpm --filter @kb-labs/docs-site docs:case-sync"`,
          });
        }
      }
      const ruFile = resolveMdxFile(docsDir, 'ru', slug);
      if (ruFile && page.translation !== 'shared') {
        const parsedRu = parseMdxFrontmatter(readFileSync(ruFile, 'utf8'));
        const rawRuRefs = (parsedRu.data.caseRefs ?? []).map((r) => String(r ?? '').trim()).filter(Boolean);
        for (const ref of rawRuRefs) {
          bind(slug, ref, path.relative(repoRoot, ruFile).split(path.sep).join('/'));
        }
        const ruSorted = [...new Set(rawRuRefs.map(normalizeCaseId).filter(Boolean))].sort();
        if (JSON.stringify(ruSorted) !== JSON.stringify(cSorted)) {
          issues.push({
            file: path.relative(repoRoot, ruFile).split(path.sep).join('/'),
            message: `RU MDX frontmatter caseRefs [${ruSorted.join(', ')}] out of sync with EN [${cSorted.join(', ')}]. Run "pnpm --filter @kb-labs/docs-site docs:case-sync"`,
          });
        }
      }
    }
  }

  if (write && issues.length === 0) {
    writeFileSync(sitemapPath, `${JSON.stringify(sitemap, null, 2)}\n`);
  }

  // 3. Build line-sorted per-pair ledger (zero Merge-Queue combined-hash collisions)
  const sortedKeys = [];
  for (const [docTarget, caseSet] of bindings.entries()) {
    for (const caseId of caseSet) {
      sortedKeys.push(`${docTarget}::${caseId}`);
    }
  }
  sortedKeys.sort((a, b) => a.localeCompare(b));

  const entries = {};
  for (const pairKey of sortedKeys) {
    const [, caseId] = pairKey.split('::');
    const scenario = scenariosById.get(caseId);
    if (!scenario) continue;
    entries[pairKey] = formatLedgerEntry(scenario);
  }

  const expectedLedger = `${JSON.stringify({ schema: 'kb.docs-case-ledger/v1', entries }, null, 2)}\n`;

  if (write && issues.length === 0) {
    mkdirSync(path.dirname(ledgerPath), { recursive: true });
    writeFileSync(ledgerPath, expectedLedger);
  } else if (!write && !existsSync(ledgerPath)) {
    issues.push({
      file: 'sites/web/apps/docs/generated/doc-case-ledger.json',
      message: 'Missing generated/doc-case-ledger.json; run "pnpm --filter @kb-labs/docs-site docs:case-sync"',
    });
  } else if (!write) {
    const currentLedgerRaw = readFileSync(ledgerPath, 'utf8');
    if (currentLedgerRaw !== expectedLedger) {
      let currentEntries = {};
      try {
        currentEntries = JSON.parse(currentLedgerRaw).entries ?? {};
      } catch {
        currentEntries = {};
      }
      const allKeys = [...new Set([...Object.keys(currentEntries), ...Object.keys(entries)])].sort();
      for (const key of allKeys) {
        if (currentEntries[key] !== entries[key]) {
          const [docTarget, caseId] = key.split('::');
          issues.push({
            file: 'sites/web/apps/docs/generated/doc-case-ledger.json',
            message: `Product case truth changed for "${docTarget}" <- ${caseId}. Refresh "${docTarget}" to match ${caseId} steps and run "pnpm --filter @kb-labs/docs-site docs:case-sync"`,
          });
        }
      }
    }
  }

  return { ok: issues.length === 0, issues, migrations, entryCount: sortedKeys.length };
}

export function ackRuSourceHash({ docsDir = defaultDocsDir, slug } = {}) {
  if (!slug) throw new Error('Usage: docs-case-sync.mjs --ack-ru <slug>');
  const normalized = slug.replace(/\.mdx$/, '');
  const enFile = resolveMdxFile(docsDir, 'en', normalized);
  const ruFile = resolveMdxFile(docsDir, 'ru', normalized);
  if (!enFile) throw new Error(`EN page not found for slug "${normalized}"`);
  if (!ruFile) throw new Error(`RU page not found for slug "${normalized}"`);

  const enParsed = parseMdxFrontmatter(readFileSync(enFile, 'utf8'));
  const hash = computeSourceHash(enParsed.data, enParsed.content);
  const rawRu = readFileSync(ruFile, 'utf8');
  const match = rawRu.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) throw new Error(`RU page "${normalized}" has no frontmatter`);
  const fm = match[1];
  const nextFm = /^sourceHash:\s*.+$/m.test(fm)
    ? fm.replace(/^sourceHash:\s*.+$/m, `sourceHash: "${hash}"`)
    : `${fm}\nsourceHash: "${hash}"`;
  writeFileSync(ruFile, `---\n${nextFm}\n---${rawRu.slice(match[0].length)}`);
  return hash;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const ackIdx = argv.indexOf('--ack-ru');
  if (ackIdx !== -1) {
    const slug = argv[ackIdx + 1];
    const hash = ackRuSourceHash({ slug });
    const resolvedRu = resolveMdxFile(defaultDocsDir, 'ru', String(slug ?? '').replace(/\.mdx$/, ''));
    const relRu = resolvedRu ? path.relative(defaultDocsDir, resolvedRu).split(path.sep).join('/') : `content/ru/${slug}`;
    process.stdout.write(`Stamped sourceHash "${hash}" on ${relRu}\n`);
    process.exit(0);
  }

  const write = argv.includes('--write');
  const allowRebind = argv.includes('--allow-rebind');
  const devkitMode = Boolean(process.env.KB_DEVKIT_MODE);
  const result = runDocsCaseSync({ write, allowRebind });

  if (write) {
    if (!result.ok) {
      for (const issue of result.issues) {
        process.stderr.write(`✗ ${issue.file}: ${issue.message}\n`);
      }
      process.exit(1);
    }
    for (const m of result.migrations ?? []) {
      process.stdout.write(
        `↻ Auto-migrated renumbered case ${m.fromId} -> ${m.toId} (${m.topicSlug}) on "${m.docTarget}" (avoided hijack by ${m.hijackerFile})\n`,
      );
    }
    process.stdout.write(`Synced doc-case ledger (${result.entryCount} case->doc bindings).\n`);
    process.exit(0);
  }

  if (devkitMode) {
    writeCheckResult(
      result.issues.map((issue) => ({
        check: 'docs-case-sync',
        severity: 'error',
        file: issue.file,
        message: issue.message,
      })),
    );
  } else if (result.ok) {
    process.stdout.write(`✓ Doc-case ledger verified (${result.entryCount} bindings).\n`);
  } else {
    for (const issue of result.issues) {
      process.stderr.write(`✗ [error] ${issue.file}: ${issue.message}\n`);
    }
    process.exitCode = 1;
  }
}
