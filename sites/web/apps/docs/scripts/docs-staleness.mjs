#!/usr/bin/env node
/**
 * docs-staleness.mjs — find doc pages affected by changed code or QA scenario files
 *
 * Modes:
 *   stdin / CHANGED_FILES (default) — outputs JSON `{ affected: [...] }`
 *   --git-diff [--committed-only] [--base <ref>] — collects changed files from git diff
 *   --summary — prints concise non-blocking reminder to stderr for pages not yet updated
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractC4DiagramPaths, extractC4DiagramUsagesFromMdx } from '../lib/c4-diagram-paths.mjs';
import {
  cliReferenceSources,
  commandSources,
  errorCatalogSource,
  sdkExportSources,
  sourceFragmentSources,
} from '../lib/doc-source-map.mjs';
import { isPageUpdatedInFiles } from './docs-bot-reconcile.mjs';
import { parseScenarioFile } from './docs-case-sync.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cwd = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(cwd, '../../../..');
const sitemapPath = join(cwd, 'sitemap.config.json');
const c4FilePath = join(cwd, 'lib', 'c4-diagrams.ts');

const NOISE_PATH_PATTERNS = [
  /(?:^|\/)__tests__\//,
  /\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs)$/,
  /_test\.go$/,
  /(?:^|\/)fixtures\//,
  /^e2e\//,
  /^tools\/kb-journey\//,
  /^tools\/kb-testservices\//,
  /^\.agents\//,
  /^\.claude\//,
  /^\.github\//,
  /^\.kb\//,
  /^scripts\/(?:ci|checks)\//,
  /^docs\/test-catalog\.md$/,
];

export function isIgnoredNoiseFile(filePath) {
  return NOISE_PATH_PATTERNS.some((pattern) => pattern.test(filePath));
}

function parseArgs(argv) {
  const args = {
    gitDiff: false,
    committedOnly: false,
    summary: false,
    base: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--git-diff') args.gitDiff = true;
    else if (token === '--committed-only') args.committedOnly = true;
    else if (token === '--summary') args.summary = true;
    else if (token === '--base' && argv[i + 1]) {
      args.base = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

function runGitLines(gitArgs) {
  const output = execFileSync('git', gitArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return output.split('\n').map((f) => f.trim()).filter(Boolean);
}

function collectGitDiffFiles({ base, committedOnly }) {
  const files = new Set();
  const candidates = base ? [base] : ['origin/master', 'master', 'HEAD~1'];

  for (const ref of candidates) {
    try {
      for (const file of runGitLines(['diff', '--name-only', `${ref}...HEAD`])) {
        files.add(file);
      }
      break;
    } catch {
      // Try next base candidate gracefully
    }
  }

  if (!committedOnly) {
    for (const gitArgs of [['diff', '--name-only'], ['diff', '--cached', '--name-only']]) {
      try {
        for (const file of runGitLines(gitArgs)) {
          files.add(file);
        }
      } catch {
        // Ignore git diff errors in non-standard worktrees
      }
    }
  }

  return [...files];
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function collectInputFiles(args) {
  if (args.gitDiff) {
    return collectGitDiffFiles(args);
  }
  if (!process.stdin.isTTY) {
    const stdinText = await readStdinText();
    const lines = stdinText.split('\n').map((f) => f.trim()).filter(Boolean);
    if (lines.length > 0) return lines;
  }
  if (process.env.CHANGED_FILES) {
    return process.env.CHANGED_FILES.split(/[\n\r\s]+/).map((f) => f.trim()).filter(Boolean);
  }
  return [];
}

function globToRegExp(glob) {
  let regex = '^';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        regex += '(?:.*/)?';
        i += 3;
      } else {
        regex += '.*';
        i += 2;
      }
      continue;
    }
    if (ch === '*') {
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += '.+^${}()|[]\\'.includes(ch) ? `\\${ch}` : ch;
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

function ownerMatches(ownerGlob, filePath) {
  return globToRegExp(ownerGlob).test(filePath);
}

function collectPages(sitemap) {
  const pages = [];
  for (const section of sitemap.sections ?? []) {
    for (const page of section.pages ?? []) {
      pages.push({
        ...page,
        type: page.type ?? section.type,
        stalenessRisk: page.stalenessRisk ?? section.stalenessRisk ?? 'medium',
      });
    }
    for (const sub of section.subsections ?? []) {
      for (const page of sub.pages ?? []) {
        pages.push({
          ...page,
          type: page.type ?? sub.type ?? section.type,
          stalenessRisk: page.stalenessRisk ?? sub.stalenessRisk ?? section.stalenessRisk ?? 'medium',
        });
      }
    }
  }
  return pages;
}

function slugToDocPath(slug) {
  const withoutIndex = slug.replace(/\/index$/, '').replace(/^index$/, '');
  return withoutIndex ? `/en/${withoutIndex}` : '/en';
}

function matchesSourceEntry(sourceEntry, filePath, exactOnly = false) {
  if (exactOnly) return sourceEntry === filePath;
  return sourceEntry === filePath || filePath.startsWith(sourceEntry + '/');
}

function collectSourceReferences(pages) {
  const pageBySlug = new Map(pages.map((page) => [page.slug, page]));
  const refs = [];
  const contentRoot = join(cwd, 'content', 'en');
  const { diagrams: c4Diagrams } = extractC4DiagramPaths(c4FilePath);

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const filePath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(filePath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.mdx')) continue;
      const content = readFileSync(filePath, 'utf8');
      const docRelative = filePath.slice(contentRoot.length + 1).replaceAll('\\', '/');
      const rawSlug = docRelative.replace(/\.mdx$/, '');
      const normalizedSlug = rawSlug.replace(/\/index$/, '');
      const page = pageBySlug.get(rawSlug) ?? pageBySlug.get(normalizedSlug) ?? pageBySlug.get(`${normalizedSlug}/index`) ?? {
        slug: rawSlug,
        stalenessRisk: 'medium',
      };

      for (const match of content.matchAll(/<CommandExamples\s+command="([^"]+)"(?:\s+match="([^"]+)")?\s*\/>/g)) {
        const sourceFile = commandSources[match[1]]?.source;
        if (sourceFile) refs.push({ page, sourceFile, refName: match[1] });
      }
      for (const match of content.matchAll(/<CodeSnippet\s+src="([^"]+)"(?:\s+title="([^"]+)")?\s*\/>/g)) {
        refs.push({
          page,
          sourceFile: `sites/web/apps/docs/snippets/${match[1]}`,
          refName: `CodeSnippet:${match[1]}`,
          exactOnly: true,
        });
      }
      if (content.includes('<NodePolicy />')) {
        refs.push({ page, sourceFile: sourceFragmentSources.nodePolicy, refName: 'NodePolicy' });
      }
      if (content.includes('<ErrorCatalog')) {
        refs.push({ page, sourceFile: errorCatalogSource, refName: 'ErrorCatalog' });
      }
      if (content.includes('<CliReference')) {
        for (const src of cliReferenceSources) refs.push({ page, sourceFile: src, refName: 'CliReference' });
      }
      if (content.includes('<SdkExports')) {
        for (const pkg of sdkExportSources) {
          refs.push({ page, sourceFile: pkg.packageJson, refName: `SdkExports:${pkg.name}` });
          for (const ep of pkg.entrypoints) refs.push({ page, sourceFile: ep.source, refName: `SdkExports:${pkg.name}` });
        }
      }
      for (const diagramId of extractC4DiagramUsagesFromMdx(content)) {
        const diagramPaths = c4Diagrams.get(diagramId) ?? [];
        for (const sourceFile of diagramPaths) {
          // Only attach exact file paths (e.g. C3/C4 `.ts` / `.go` files), never broad C1/C2 directory prefixes
          if (!/\.[a-z0-9]+$/i.test(path.basename(sourceFile))) continue;
          refs.push({ page, sourceFile, refName: `C4Diagram:${diagramId}`, exactOnly: true });
        }
      }
    }
  }

  if (existsSync(contentRoot)) walk(contentRoot);
  return refs;
}

function addOrUpgradeMatch(affectedMap, page, file, matchKind, matchedOwner, specificity, sourceRef) {
  const rank = { exact: 3, 'case-ref': 2, zone: 1 };
  if (!affectedMap.has(page.slug)) {
    affectedMap.set(page.slug, {
      slug: page.slug,
      type: page.type,
      docPath: slugToDocPath(page.slug),
      stalenessRisk: page.stalenessRisk,
      matchedFiles: [],
      matchedOwner,
      specificity,
      matchKind,
      ...(sourceRef ? { sourceReferences: [] } : {}),
    });
  }
  const entry = affectedMap.get(page.slug);
  if (!entry.matchedFiles.includes(file)) entry.matchedFiles.push(file);

  if ((rank[matchKind] ?? 0) > (rank[entry.matchKind] ?? 0) || (matchKind === entry.matchKind && specificity > entry.specificity)) {
    entry.matchKind = matchKind;
    entry.matchedOwner = matchedOwner;
    entry.specificity = specificity;
  }
  if (sourceRef) {
    entry.sourceReferences ??= [];
    if (!entry.sourceReferences.includes(sourceRef)) entry.sourceReferences.push(sourceRef);
  }
}

function needsSourceCheckReminder(pending) {
  return pending.some((entry) =>
    (entry.sourceReferences ?? []).some((ref) =>
      ref === 'CliReference'
      || ref === 'ErrorCatalog'
      || ref === 'NodePolicy'
      || ref.startsWith('SdkExports:')
      || Boolean(commandSources[ref]),
    ),
  );
}

function printSummary(affected, changedFiles) {
  const fileSet = new Set(changedFiles);
  const pending = affected.filter((page) => !isPageUpdatedInFiles(page, fileSet));
  if (pending.length === 0) return;

  const lines = [
    `[docs-staleness] ${pending.length} doc page(s) may need review for your changes:`,
    ...pending.map((page) => {
      const refs = page.sourceReferences?.length ? ` (${page.sourceReferences.join(', ')})` : '';
      return `  - [${page.matchKind}/${page.stalenessRisk}] ${page.slug}${refs} <- ${page.matchedFiles.slice(0, 3).join(', ')}`;
    }),
  ];

  if (needsSourceCheckReminder(pending)) {
    lines.push('[docs-staleness] Generated snapshot sources touched — run: pnpm --filter @kb-labs/docs-site docs:source-check');
  }
  lines.push('[docs-staleness] Update the doc page(s) or explain no-change & resolve Docs Bot threads before merge.');
  process.stderr.write(`${lines.join('\n')}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const changedFiles = await collectInputFiles(args);

  if (changedFiles.length === 0) {
    if (!args.summary) process.stdout.write(JSON.stringify({ affected: [] }));
    process.exit(0);
  }
  if (!existsSync(sitemapPath)) {
    if (args.summary) {
      process.exit(0);
    }
    process.stderr.write('sitemap.config.json not found\n');
    process.exit(1);
  }

  const sitemap = JSON.parse(readFileSync(sitemapPath, 'utf-8'));
  const pages = collectPages(sitemap);
  const sourceRefs = collectSourceReferences(pages);
  const affectedMap = new Map();

  const pageBySlug = new Map(pages.map((page) => [page.slug, page]));

  for (const file of changedFiles) {
    if (isIgnoredNoiseFile(file)) continue;

    const exactRefs = sourceRefs.filter((ref) => matchesSourceEntry(ref.sourceFile, file, Boolean(ref.exactOnly)));
    for (const ref of exactRefs) {
      addOrUpgradeMatch(affectedMap, ref.page, file, 'exact', `source:${ref.refName}`, Number.MAX_SAFE_INTEGER, ref.refName);
    }

    const scenarioMatch = file.match(/^docs\/qa\/scenarios\/((?:S|PC)-\d+)(?:-[^/]+)?\.md$/);
    if (scenarioMatch) {
      const caseId = scenarioMatch[1];
      for (const page of pages) {
        if (page.caseRefs?.some((ref) => ref === caseId || ref.startsWith(`${caseId}.`))) {
          addOrUpgradeMatch(affectedMap, page, file, 'case-ref', `case:${caseId}`, Number.MAX_SAFE_INTEGER - 1, caseId);
        }
      }
      const absScenario = join(repoRoot, file);
      if (existsSync(absScenario)) {
        const parsedScenario = parseScenarioFile(absScenario, file);
        for (const target of parsedScenario?.docTargets ?? []) {
          const matchedPage = pageBySlug.get(target) ?? pageBySlug.get(`${target}/index`);
          if (matchedPage) {
            addOrUpgradeMatch(affectedMap, matchedPage, file, 'case-ref', `case:${caseId}`, Number.MAX_SAFE_INTEGER - 1, caseId);
          } else if (target.endsWith('.md')) {
            addOrUpgradeMatch(
              affectedMap,
              { slug: target, type: 'repo-doc', stalenessRisk: 'high' },
              file,
              'case-ref',
              `case:${caseId}`,
              Number.MAX_SAFE_INTEGER - 1,
              caseId,
            );
          }
        }
      }
    }

    const matches = [];
    for (const page of pages) {
      if (!page.owners?.length) continue;
      for (const owner of page.owners) {
        if (ownerMatches(owner, file)) {
          matches.push({ page, owner, specificity: owner.replace(/\/\*\*$/, '').split('/').length });
          break;
        }
      }
    }
    if (matches.length === 0) continue;
    const maxSpec = Math.max(...matches.map((m) => m.specificity));
    for (const { page, owner, specificity } of matches) {
      if (specificity < maxSpec) continue;
      if (exactRefs.some((r) => r.page.slug === page.slug)) continue;
      addOrUpgradeMatch(affectedMap, page, file, 'zone', owner, specificity);
    }
  }

  const affected = [...affectedMap.values()].sort((a, b) => {
    const kindRank = { exact: 0, 'case-ref': 1, zone: 2 };
    const riskRank = { high: 0, medium: 1, low: 2 };
    return (kindRank[a.matchKind] ?? 2) - (kindRank[b.matchKind] ?? 2)
      || (riskRank[a.stalenessRisk] ?? 1) - (riskRank[b.stalenessRisk] ?? 1)
      || a.slug.localeCompare(b.slug);
  });

  if (args.summary) {
    printSummary(affected, changedFiles);
    return;
  }

  process.stdout.write(JSON.stringify({ affected }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
