#!/usr/bin/env node
import { writeCheckResult } from '../../../../../scripts/checks/lib/check-result.mjs';
/**
 * docs-audit.mjs — KB Labs Docs structural, link, anchor, owner, caseRef & i18n audit
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path, { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import { extractC4DiagramPaths, extractC4DiagramUsagesFromMdx } from '../lib/c4-diagram-paths.mjs';
import { computeSourceHash, extractSourceDirectives, syncDocSources } from '../lib/expand-doc-sources.mjs';
import { createHeadingSlugger } from '../lib/slugify.mjs';
import { runDocsCaseSync } from './docs-case-sync.mjs';

function resolveSourceHashSeverity() {
  if (process.env.KB_DOCS_ALLOW_WIP_I18N === '1') return 'warning';
  if (process.env.KB_DOCS_STRICT_I18N === '1') return 'error';
  if (process.env.GITHUB_EVENT_NAME === 'merge_group') return 'error';
  if (process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)) {
    try {
      const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      if (ev?.pull_request?.draft === true) return 'warning';
      return 'error';
    } catch {
      return 'error';
    }
  }
  if (process.env.CI === 'true') return 'error';
  return 'warning';
}

const BANNED_DOC_SNIPPET_PATTERNS = [
  { regex: /\bkb-create\s+(?:swap|install-service)\b/, reason: 'retired V1 kb-create command (use V2 kb-create install/update/apply)' },
  { regex: /\bkb\s+marketplace\s+plugins\s+refresh\b/, reason: 'non-existent command (use "kb marketplace sync")' },
  { regex: /\bkb\s+mind\s+rag-(?:query|index)\b/, reason: 'retired Mind command (use "kb mind ask", "kb mind search", or "kb mind index update")' },
  { regex: /\bkb\s+plugin:validate\b/, reason: 'non-existent CLI command' },
  { regex: /\bdefinePluginManifest\b/, reason: 'non-existent @kb-labs/sdk symbol (use "defineManifest")' },
];

function auditCodeSnippetsInMarkdown(markdown, sourcePath, items) {
  const lines = markdown.split('\n');
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';
  let fenceMeta = '';
  const isUserGuide = sourcePath.includes('/use/') || sourcePath.includes('/build/') || sourcePath.includes('/deploy/');

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (!fenceChar) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})([A-Za-z0-9_-]*)(.*)$/);
      if (openMatch) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        fenceLang = (openMatch[2] ?? '').toLowerCase();
        fenceMeta = openMatch[3] ?? '';
      }
      continue;
    }

    const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
    if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
      fenceChar = '';
      fenceLen = 0;
      fenceLang = '';
      fenceMeta = '';
      continue;
    }

    if (fenceMeta.includes('doc-lint-ignore') || line.includes('doc-lint-ignore')) continue;

    for (const rule of BANNED_DOC_SNIPPET_PATTERNS) {
      if (rule.regex.test(line)) {
        items.push({
          target: sourcePath,
          severity: 'error',
          message: `Line ${idx + 1}: snippet uses ${rule.reason}`,
        });
      }
    }

    if (isUserGuide && /\bkb-devkit\b/.test(line)) {
      items.push({
        target: sourcePath,
        severity: 'error',
        message: `Line ${idx + 1}: user guide snippet invokes internal monorepo "kb-devkit" binary (not shipped by kb-create)`,
      });
    }

    if (isUserGuide && ['ts', 'tsx', 'js', 'jsx', 'typescript', 'javascript'].includes(fenceLang)) {
      if (/from\s+['"]@kb-labs\/(?:core|shared|studio)-[^'"]+['"]/.test(line)) {
        items.push({
          target: sourcePath,
          severity: 'error',
          message: `Line ${idx + 1}: authoring snippet imports internal "@kb-labs/core-*", "@kb-labs/shared-*", or "@kb-labs/studio-*" package (use "@kb-labs/sdk", "@kb-labs/sdk/studio", or "@kb-labs/platform-client")`,
        });
      }
    }
  }
}

const DEVKIT_MODE = Boolean(process.env.KB_DEVKIT_MODE);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cwd = DEVKIT_MODE ? (process.env.KB_DEVKIT_PACKAGE_DIR ?? path.resolve(scriptDir, '..')) : path.resolve(scriptDir, '..');
const repoRoot = path.resolve(cwd, '../../../..');
const contentRoot = join(cwd, 'content');
const contentDir = join(contentRoot, 'en');
const sitemapPath = join(cwd, 'sitemap.config.json');
const scenariosDir = join(repoRoot, 'docs/qa/scenarios');

function isKebabCase(str) {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(str);
}

function walkContent(dir, baseRoot = dir, depth = 0) {
  const files = [];
  const dirs = [];
  if (!existsSync(dir)) return { files, dirs };
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('_') || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      dirs.push({ path: full, rel: relative(baseRoot, full).split(path.sep).join('/'), depth });
      const sub = walkContent(full, baseRoot, depth + 1);
      files.push(...sub.files);
      dirs.push(...sub.dirs);
    } else if (entry.endsWith('.mdx')) {
      files.push({ path: full, rel: relative(baseRoot, full).split(path.sep).join('/') });
    }
  }
  return { files, dirs };
}

function collectSlugs(sitemap) {
  const map = new Map();
  function addPages(pages) {
    for (const page of pages ?? []) {
      map.set(page.slug, page);
    }
  }
  for (const section of sitemap.sections ?? []) {
    addPages(section.pages);
    for (const sub of section.subsections ?? []) {
      addPages(sub.pages);
    }
  }
  return map;
}

function ownerBasePath(ownerGlob) {
  const idx = ownerGlob.search(/[*?[{]/);
  if (idx === -1) return ownerGlob;
  const prefix = ownerGlob.slice(0, idx).replace(/\/+$/, '');
  return prefix || '.';
}

function loadKnownScenarios() {
  const ids = new Set();
  if (!existsSync(scenariosDir)) return ids;
  for (const entry of readdirSync(scenariosDir)) {
    if (!entry.endsWith('.md')) continue;
    const raw = readFileSync(join(scenariosDir, entry), 'utf8');
    const match = raw.match(/^---\s*\n([\s\S]*?)\n---/);
    if (match) {
      const idMatch = match[1].match(/^id:\s*([A-Z]+-\d+)/m);
      if (idMatch) ids.add(idMatch[1]);
    }
    const stem = entry.match(/^([A-Z]+-\d+)/);
    if (stem) ids.add(stem[1]);
  }
  return ids;
}

function loadSnapshots() {
  const loadJson = (name) => {
    const file = join(cwd, 'generated', name);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  };
  return {
    generatedSources: loadJson('doc-source-snippets.json'),
    snapshots: {
      errorsCatalog: loadJson('errors-catalog.json'),
      cliReference: loadJson('cli-reference.json'),
      sdkExports: loadJson('sdk-exports.json'),
    },
  };
}

function extractAnchorsFromMarkdown(markdown) {
  const anchors = new Set();
  const nextSlug = createHeadingSlugger();
  let inCode = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (m) anchors.add(nextSlug(m[2]));
  }
  return anchors;
}

function extractMarkdownLinks(markdown) {
  const links = [];
  let inCode = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const withoutInlineCode = line.replace(/`[^`]*`/g, '');
    for (const match of withoutInlineCode.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      links.push(match[1]);
    }
  }
  for (const passportMatch of markdown.matchAll(/<ContextPassport\s+([\s\S]*?)\/>/g)) {
    const prereqRaw = passportMatch[1]?.match(/prerequisites="([^"]*)"/)?.[1];
    if (!prereqRaw) continue;
    for (const entry of prereqRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
      const paren = entry.match(/^.+?\s*\(([^)]+)\)\s*$/);
      if (paren?.[1]?.trim().startsWith('/')) {
        links.push(paren[1].trim());
        continue;
      }
      const pipeParts = entry.split('|').map((p) => p.trim());
      if (pipeParts.length === 2 && pipeParts[1]?.startsWith('/')) {
        links.push(pipeParts[1]);
      }
    }
  }
  return links;
}

function normalizeUrlPath(slug) {
  return '/' + slug.replace(/\/index$/, '').replace(/^index$/, '');
}

function main() {
  const items = [];

  if (!existsSync(sitemapPath)) {
    items.push({ target: 'sitemap.config.json', severity: 'error', message: 'sitemap.config.json not found' });
    return finish(items);
  }
  if (!existsSync(contentDir)) {
    items.push({ target: 'content/en/', severity: 'error', message: 'content/en/ directory not found' });
    return finish(items);
  }

  const sitemap = JSON.parse(readFileSync(sitemapPath, 'utf-8'));
  const slugMap = collectSlugs(sitemap);
  const { files, dirs } = walkContent(contentDir);
  const fileSet = new Set(files.map((f) => f.rel));
  const knownScenarios = loadKnownScenarios();
  const { generatedSources, snapshots } = loadSnapshots();

  // 1. Coverage
  for (const [slug, page] of slugMap) {
    if (page.status === 'missing') continue;
    const direct = `${slug}.mdx`;
    const asIndex = `${slug}/index.mdx`;
    if (!fileSet.has(direct) && !fileSet.has(asIndex)) {
      items.push({ target: `content/en/${direct}`, severity: 'error', message: `Sitemap slug "${slug}" has no matching MDX file` });
    }
  }

  // 2. Orphans
  const knownFiles = new Set();
  for (const [slug] of slugMap) {
    knownFiles.add(`${slug}.mdx`);
    knownFiles.add(`${slug}/index.mdx`);
  }
  for (const section of sitemap.sections ?? []) {
    knownFiles.add(`${section.id}/index.mdx`);
  }
  for (const file of files) {
    if (!knownFiles.has(file.rel)) {
      items.push({ target: `content/en/${file.rel}`, severity: 'error', message: 'Not listed in sitemap.config.json' });
    }
  }

  // 3. Frontmatter
  const parsedEnBySlug = new Map();
  for (const file of files) {
    const raw = readFileSync(file.path, 'utf-8');
    const { data, content } = matter(raw);
    const slug = file.rel.replace(/\.mdx$/, '');
    parsedEnBySlug.set(slug, { file, raw, data, content });

    if (!data.title || typeof data.title !== 'string') {
      items.push({ target: `content/en/${file.rel}`, severity: 'error', message: 'Missing required frontmatter field: title' });
    }
    if (!data.description || typeof data.description !== 'string') {
      items.push({ target: `content/en/${file.rel}`, severity: 'error', message: 'Missing required frontmatter field: description' });
    }
    if (!data.updatedAt || !/^\d{4}-\d{2}-\d{2}$/.test(String(data.updatedAt))) {
      items.push({ target: `content/en/${file.rel}`, severity: 'error', message: 'Missing or invalid frontmatter field: updatedAt (expected YYYY-MM-DD)' });
    }
    if (data.maturity !== undefined && !['stable', 'beta'].includes(String(data.maturity))) {
      items.push({ target: `content/en/${file.rel}`, severity: 'error', message: `Invalid frontmatter maturity "${data.maturity}" (expected "stable" or "beta")` });
    }
    for (const ref of data.caseRefs ?? []) {
      const baseId = String(ref).split('.')[0];
      if (knownScenarios.size > 0 && !knownScenarios.has(baseId)) {
        items.push({ target: `content/en/${file.rel}`, severity: 'error', message: `Unknown caseRef "${ref}"` });
      }
    }
    let expandedEn = content;
    try {
      if (generatedSources) {
        expandedEn = syncDocSources(content, `content/en/${file.rel}`, generatedSources, snapshots);
      }
    } catch {
      expandedEn = content;
    }
    auditCodeSnippetsInMarkdown(expandedEn, `content/en/${file.rel}`, items);
  }

  // 4. Naming
  for (const file of files) {
    const name = basename(file.rel, '.mdx');
    if (name !== 'index' && !isKebabCase(name)) {
      items.push({ target: `content/en/${file.rel}`, severity: 'error', message: `Filename "${name}" violates kebab-case` });
    }
  }
  for (const dir of dirs) {
    const name = basename(dir.rel);
    if (!isKebabCase(name)) {
      items.push({ target: `content/en/${dir.rel}/`, severity: 'error', message: `Directory "${name}" violates kebab-case` });
    }
  }

  // 5. Index & _meta.json
  for (const dir of dirs) {
    if (!existsSync(join(dir.path, 'index.mdx'))) {
      items.push({ target: `content/en/${dir.rel}/index.mdx`, severity: 'error', message: `Directory "${dir.rel}" has no index.mdx` });
    }
    if (!existsSync(join(dir.path, '_meta.json'))) {
      items.push({ target: `content/en/${dir.rel}/_meta.json`, severity: 'error', message: `Directory "${dir.rel}" has no _meta.json` });
    }
  }

  // 6. Depth
  for (const dir of dirs) {
    if (dir.depth > 1) items.push({ target: `content/en/${dir.rel}/`, severity: 'error', message: `Exceeds max depth of 2: "${dir.rel}"` });
  }
  for (const file of files) {
    const depth = file.rel.split('/').length - 1;
    if (depth > 2) items.push({ target: `content/en/${file.rel}`, severity: 'error', message: `Exceeds max depth of 2: "${file.rel}"` });
  }

  // 7. Owners existence, maturity & caseRefs validation (no legacy aliases)
  for (const [slug, page] of slugMap) {
    if (page.maturity !== undefined && !['stable', 'beta'].includes(String(page.maturity))) {
      items.push({ target: `sitemap.config.json#${slug}`, severity: 'error', message: `Invalid maturity "${page.maturity}" on "${slug}" (expected "stable" or "beta")` });
    }
    if (page.legacySlugs !== undefined) {
      items.push({ target: `sitemap.config.json#${slug}`, severity: 'error', message: `legacySlugs is forbidden on "${slug}" — update callers directly instead of adding legacy redirects` });
    }
    if (page.type !== 'auto' && !page.static && (!page.owners || page.owners.length === 0)) {
      items.push({ target: `sitemap.config.json#${slug}`, severity: 'error', message: `Slug "${slug}" has no owners defined` });
    }
    for (const owner of page.owners ?? []) {
      const base = ownerBasePath(owner);
      if (!existsSync(join(repoRoot, base))) {
        items.push({ target: `sitemap.config.json#${slug}`, severity: 'error', message: `Owner path "${owner}" (base "${base}") does not exist` });
      }
    }
    for (const ref of page.caseRefs ?? []) {
      const baseId = String(ref).split('.')[0];
      if (knownScenarios.size > 0 && !knownScenarios.has(baseId)) {
        items.push({ target: `sitemap.config.json#${slug}`, severity: 'error', message: `Unknown caseRef "${ref}" in sitemap` });
      }
    }
  }

  // 8. i18n parity, sourceHash, and directive parity
  const ruDir = join(contentRoot, 'ru');
  const { files: ruFiles, dirs: ruDirs } = walkContent(ruDir);
  const parsedRuBySlug = new Map();
  const sourceHashSeverity = resolveSourceHashSeverity();

  for (const ruFile of ruFiles) {
    const raw = readFileSync(ruFile.path, 'utf-8');
    const { data, content } = matter(raw);
    const slug = ruFile.rel.replace(/\.mdx$/, '');
    parsedRuBySlug.set(slug, { file: ruFile, raw, data, content });
    let expandedRu = content;
    try {
      if (generatedSources) {
        expandedRu = syncDocSources(content, `content/ru/${ruFile.rel}`, generatedSources, snapshots);
      }
    } catch {
      expandedRu = content;
    }
    auditCodeSnippetsInMarkdown(expandedRu, `content/ru/${ruFile.rel}`, items);
    if (!fileSet.has(ruFile.rel)) {
      items.push({ target: `content/ru/${ruFile.rel}`, severity: 'error', message: `Orphan RU translation content/ru/${ruFile.rel}` });
    }
  }

  for (const [slug, page] of slugMap) {
    const policy = page.translation ?? 'optional';
    const rel = `${slug}.mdx`;
    if (policy === 'shared') continue;
    const enEntry = parsedEnBySlug.get(slug);
    const ruEntry = parsedRuBySlug.get(slug);
    if (!ruEntry) {
      items.push({
        target: `content/ru/${rel}`,
        severity: policy === 'required' ? 'error' : 'warning',
        message: `Missing ${policy} RU translation for content/en/${rel}`,
      });
      continue;
    }
    if (enEntry) {
      if (!ruEntry.data.title || !ruEntry.data.description || !ruEntry.data.updatedAt) {
        items.push({ target: `content/ru/${rel}`, severity: 'error', message: 'RU frontmatter must include title, description, and updatedAt' });
      }
      const expectedHash = computeSourceHash(enEntry.data, enEntry.content);
      if (ruEntry.data.sourceHash !== expectedHash) {
        items.push({
          target: `content/ru/${rel}`,
          severity: sourceHashSeverity,
          message: `Outdated RU translation: sourceHash is "${ruEntry.data.sourceHash ?? 'missing'}", expected "${expectedHash}" (update RU transcreation or run "pnpm --filter @kb-labs/docs-site docs:ack-ru ${slug}" for typo-only EN edits)`,
        });
      }
      const enDirectives = extractSourceDirectives(enEntry.content);
      const ruDirectives = extractSourceDirectives(ruEntry.content);
      if (JSON.stringify(enDirectives) !== JSON.stringify(ruDirectives)) {
        items.push({
          target: `content/ru/${rel}`,
          severity: 'error',
          message: `Source directive mismatch with EN: EN [${enDirectives.join(', ')}] vs RU [${ruDirectives.join(', ')}]`,
        });
      }
    }
  }

  for (const dir of ruDirs) {
    if (!existsSync(join(dir.path, '_meta.json'))) {
      items.push({ target: `content/ru/${dir.rel}/_meta.json`, severity: 'error', message: `RU directory "${dir.rel}" has no _meta.json` });
    }
  }

  // 9. Internal link & anchor validation
  const validRoutes = new Set([
    '/',
    '/en',
    '/ru',
    '/en/errors',
    '/ru/errors',
    '/mcp',
    '/llms.txt',
  ]);
  const anchorsByLocaleAndRoute = new Map();

  for (const locale of ['en', 'ru']) {
    for (const [slug] of slugMap) {
      const route = normalizeUrlPath(slug);
      validRoutes.add(`/${locale}${route === '/' ? '' : route}`);
      const entry = locale === 'ru' && parsedRuBySlug.has(slug)
        ? parsedRuBySlug.get(slug)
        : parsedEnBySlug.get(slug);
      if (!entry) continue;
      let expanded = entry.content;
      try {
        if (generatedSources) {
          expanded = syncDocSources(entry.content, `content/${locale}/${slug}.mdx`, generatedSources, snapshots);
        }
      } catch {
        // reported by docs-source-check
      }
      anchorsByLocaleAndRoute.set(`/${locale}${route === '/' ? '' : route}`, {
        anchors: extractAnchorsFromMarkdown(expanded),
        markdown: expanded,
        sourcePath: `content/${entry === parsedRuBySlug.get(slug) ? 'ru' : 'en'}/${slug}.mdx`,
        ownLocale: locale,
      });
    }
  }

  for (const [fullRoute, info] of anchorsByLocaleAndRoute) {
    if (fullRoute.startsWith('/ru/') && info.sourcePath.startsWith('content/en/')) continue;

    for (const href of extractMarkdownLinks(info.markdown)) {
      if (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:')) continue;
      const [rawPath, hash] = href.split('#');
      if (rawPath.endsWith('.md') || rawPath.startsWith('/api/')) continue;

      let targetRoute = fullRoute;
      if (rawPath) {
        let normalizedPath = rawPath.replace(/\/+$/, '') || '/';
        if (normalizedPath === '/llms.txt' || normalizedPath === '/mcp') continue;
        if (!normalizedPath.startsWith('/en') && !normalizedPath.startsWith('/ru')) {
          if (normalizedPath.startsWith('/')) {
            normalizedPath = `/${info.ownLocale}${normalizedPath}`;
          } else {
            continue;
          }
        }
        targetRoute = normalizedPath;
        const isDynamicKnown = targetRoute.startsWith(`/${info.ownLocale}/reference/ui-kit/`)
          || targetRoute.startsWith('/en/errors/')
          || targetRoute.startsWith('/ru/errors/');
        if (!validRoutes.has(targetRoute) && !isDynamicKnown) {
          items.push({ target: info.sourcePath, severity: 'error', message: `Broken internal link "${href}" (target "${targetRoute}" does not exist)` });
          continue;
        }
      }

      if (hash && anchorsByLocaleAndRoute.has(targetRoute)) {
        const targetAnchors = anchorsByLocaleAndRoute.get(targetRoute).anchors;
        const decodedHash = decodeURIComponent(hash);
        if (!targetAnchors.has(decodedHash)) {
          items.push({ target: info.sourcePath, severity: 'error', message: `Broken anchor "${href}" (heading "#${decodedHash}" not found on "${targetRoute}")` });
        }
      }
    }
  }

  // 10. C4 diagram paths and MDX usage validation
  const c4FilePath = join(cwd, 'lib/c4-diagrams.ts');
  const { diagrams: c4Diagrams, allEntries: c4PathEntries } = extractC4DiagramPaths(c4FilePath);
  if (c4PathEntries.length === 0) {
    items.push({
      target: 'lib/c4-diagrams.ts',
      severity: 'error',
      message: 'No repo paths extracted from lib/c4-diagrams.ts (parser drift or empty diagram definitions)',
    });
  } else {
    for (const { diagramId, path: relPath } of c4PathEntries) {
      if (!existsSync(join(repoRoot, relPath))) {
        items.push({
          target: 'lib/c4-diagrams.ts',
          severity: 'error',
          message: `C4 diagram "${diagramId}" references non-existent repo path "${relPath}"`,
        });
      }
    }
    for (const [slug, entry] of parsedEnBySlug) {
      for (const diagramId of extractC4DiagramUsagesFromMdx(entry.content)) {
        if (!c4Diagrams.has(diagramId)) {
          items.push({
            target: `content/en/${slug}.mdx`,
            severity: 'error',
            message: `Unknown C4Diagram id "${diagramId}" (not defined in lib/c4-diagrams.ts)`,
          });
        }
      }
    }
    for (const [slug, entry] of parsedRuBySlug) {
      for (const diagramId of extractC4DiagramUsagesFromMdx(entry.content)) {
        if (!c4Diagrams.has(diagramId)) {
          items.push({
            target: `content/ru/${slug}.mdx`,
            severity: 'error',
            message: `Unknown C4Diagram id "${diagramId}" (not defined in lib/c4-diagrams.ts)`,
          });
        }
      }
    }
  }

  // 11. Case-First ledger & caseRefs cross-sync verification
  const caseSyncResult = runDocsCaseSync({ repoRoot, docsDir: cwd, write: false });
  for (const issue of caseSyncResult.issues) {
    items.push({
      target: issue.file,
      severity: 'error',
      message: issue.message,
    });
  }

  finish(items);
}

function finish(items) {
  const errors = items.filter((i) => i.severity === 'error');
  const warnings = items.filter((i) => i.severity === 'warning');

  if (DEVKIT_MODE) {
    writeCheckResult(items.map(({ target, ...issue }) => ({ ...issue, file: target })));
  } else if (items.length === 0) {
    console.log('✓ All doc conventions, owners, caseRefs, links, anchors, and EN/RU checks pass');
  } else {
    for (const item of items) {
      const icon = item.severity === 'error' ? '✗' : '⚠';
      console.log(`\n${icon} [${item.severity}] ${item.target}`);
      console.log(`  ${item.message}`);
    }
    console.log('\n─────────────────────────────────────');
    console.log(`${errors.length} error(s)   ${warnings.length} warning(s)`);
    if (errors.length > 0) process.exitCode = 1;
  }
}

main();
