#!/usr/bin/env node
/**
 * docs-staleness.mjs — find doc pages affected by changed code or QA scenario files
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  cliReferenceSources,
  commandSources,
  errorCatalogSource,
  sdkExportSources,
  sourceFragmentSources,
} from '../lib/doc-source-map.mjs';

const cwd = process.cwd();
const sitemapPath = join(cwd, 'sitemap.config.json');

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

function matchesSourceEntry(sourceEntry, filePath) {
  return sourceEntry === filePath || filePath.startsWith(sourceEntry + '/');
}

function collectSourceReferences(pages) {
  const pageBySlug = new Map(pages.map((page) => [page.slug, page]));
  const refs = [];
  const contentRoot = join(cwd, 'content', 'en');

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

function main() {
  const changedFiles = readFileSync(0, 'utf8').split('\n').map((f) => f.trim()).filter(Boolean);
  if (changedFiles.length === 0) {
    process.stdout.write(JSON.stringify({ affected: [] }));
    process.exit(0);
  }
  if (!existsSync(sitemapPath)) {
    process.stderr.write('sitemap.config.json not found\n');
    process.exit(1);
  }

  const sitemap = JSON.parse(readFileSync(sitemapPath, 'utf-8'));
  const pages = collectPages(sitemap);
  const sourceRefs = collectSourceReferences(pages);
  const affectedMap = new Map();

  for (const file of changedFiles) {
    const exactRefs = sourceRefs.filter((ref) => matchesSourceEntry(ref.sourceFile, file));
    for (const ref of exactRefs) {
      addOrUpgradeMatch(affectedMap, ref.page, file, 'exact', `source:${ref.refName}`, Number.MAX_SAFE_INTEGER, ref.refName);
    }

    const scenarioMatch = file.match(/^docs\/qa\/scenarios\/([A-Z]+-\d+)-[^/]+\.md$/);
    if (scenarioMatch) {
      const caseId = scenarioMatch[1];
      for (const page of pages) {
        if (page.caseRefs?.some((ref) => ref === caseId || ref.startsWith(`${caseId}.`))) {
          addOrUpgradeMatch(affectedMap, page, file, 'case-ref', `case:${caseId}`, Number.MAX_SAFE_INTEGER - 1, caseId);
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

  process.stdout.write(JSON.stringify({ affected }, null, 2));
}

main();
