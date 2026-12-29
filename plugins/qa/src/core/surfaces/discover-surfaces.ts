import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join, relative } from 'node:path';
import type { QACase, QACaseClaim, QADiscoveredSurface } from '../../contracts/index.js';
import { resolveModuleForPath } from '../modules/module-map.js';

interface RawPackageJson {
  name?: string;
  description?: string;
  private?: boolean;
}

function safeReadJson(filePath: string): RawPackageJson | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as RawPackageJson;
  } catch {
    return null;
  }
}

function safeReadText(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function walkFiles(dir: string, predicate: (rel: string, name: string) => boolean, root: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  const skip = new Set(['node_modules', 'dist', 'build', '.git', '.worktrees', 'coverage']);

  const visit = (current: string) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        const rel = relative(root, full).replaceAll('\\', '/');
        if (predicate(rel, entry.name)) {
          results.push(full);
        }
      }
    }
  };

  visit(dir);
  return results.sort();
}

function findPluginManifestFile(pluginDir: string): string | null {
  const candidates = [
    join(pluginDir, 'src', 'manifest.ts'),
    join(pluginDir, 'src', 'manifest.v3.ts'),
    join(pluginDir, 'entry', 'src', 'manifest.ts'),
    join(pluginDir, 'packages', 'entry', 'src', 'manifest.ts'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Discover public product surfaces (plugins, CLI commands, kb-create subcommands,
 * REST routes, adapters, and untagged E2E specs) and map them against the QA case catalog.
 */
export function discoverProductSurfaces(
  root: string,
  cases: readonly QACase[],
  claims: readonly QACaseClaim[],
): QADiscoveredSurface[] {
  const surfaces: QADiscoveredSurface[] = [];
  const seenIds = new Set<string>();

  const addSurface = (entry: Omit<QADiscoveredSurface, 'coveredByCaseIds'>) => {
    if (seenIds.has(entry.id)) {
      return;
    }
    seenIds.add(entry.id);
    surfaces.push({ ...entry, coveredByCaseIds: [] });
  };

  // 1. Plugins & their declared CLI commands
  const pluginsRoot = join(root, 'plugins');
  if (existsSync(pluginsRoot)) {
    let pluginDirs: Dirent[];
    try {
      pluginDirs = readdirSync(pluginsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      pluginDirs = [];
    }
    for (const dirEntry of pluginDirs) {
      const pluginDir = join(pluginsRoot, dirEntry.name);
      const pkgPath = join(pluginDir, 'package.json');
      const pkg = safeReadJson(pkgPath);
      const manifestPath = findPluginManifestFile(pluginDir);
      const relSource = relative(root, manifestPath ?? pkgPath).replaceAll('\\', '/');
      const mod = resolveModuleForPath(relSource);

      const manifestSource = manifestPath ? safeReadText(manifestPath) : null;
      const manifestIdMatch = manifestSource?.match(/\bid\s*:\s*['"](@[^'"]+|[\w-]+)['"]/);
      const pluginId = manifestIdMatch?.[1] ?? pkg?.name ?? `@kb-labs/${dirEntry.name}`;

      if (existsSync(pkgPath) || manifestPath) {
        addSurface({
          id: `plugin:${pluginId}`,
          kind: 'plugin',
          label: pluginId,
          summary: pkg?.description ?? `Plugin ${dirEntry.name}`,
          module: mod.label,
          sourcePath: relSource,
        });
      }

      if (manifestSource) {
        // Extract CLI command declarations from `commands: [ { path: '...' } ]`
        const commandsIdx = manifestSource.indexOf('commands:');
        if (commandsIdx >= 0) {
          const commandsSection = manifestSource.slice(commandsIdx);
          for (const match of commandsSection.matchAll(/\bpath\s*:\s*['"]([a-z0-9][\w:-]*(?:\s+[a-z0-9][\w:-]*)*)['"]/gi)) {
            const cmdPath = match[1]?.trim();
            if (!cmdPath || cmdPath.startsWith('/')) {
              continue;
            }
            addSurface({
              id: `cli:kb ${cmdPath}`,
              kind: 'cli',
              label: `kb ${cmdPath}`,
              summary: `${pluginId} CLI command`,
              module: mod.label,
              sourcePath: relSource,
            });
          }
        }
      }
    }
  }

  // 2. Adapters (`adapters/*/package.json`)
  const adaptersRoot = join(root, 'adapters');
  if (existsSync(adaptersRoot)) {
    let adapterDirs: Dirent[];
    try {
      adapterDirs = readdirSync(adaptersRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      adapterDirs = [];
    }
    for (const dirEntry of adapterDirs) {
      const pkgPath = join(adaptersRoot, dirEntry.name, 'package.json');
      const pkg = safeReadJson(pkgPath);
      if (!pkg?.name) {
        continue;
      }
      const relSource = relative(root, pkgPath).replaceAll('\\', '/');
      const mod = resolveModuleForPath(relSource);
      addSurface({
        id: `adapter:${pkg.name}`,
        kind: 'adapter',
        label: pkg.name,
        summary: pkg.description ?? `Platform adapter (${dirEntry.name})`,
        module: mod.label,
        sourcePath: relSource,
      });
    }
  }

  // 3. `tools/kb-create/cmd/*.go` Cobra subcommands
  const kbCreateCmdDir = join(root, 'tools', 'kb-create', 'cmd');
  if (existsSync(kbCreateCmdDir)) {
    for (const filePath of walkFiles(kbCreateCmdDir, (_rel, name) => name.endsWith('.go') && !name.endsWith('_test.go'), root)) {
      const source = safeReadText(filePath);
      if (!source) {
        continue;
      }
      const relSource = relative(root, filePath).replaceAll('\\', '/');
      const mod = resolveModuleForPath(relSource);
      for (const match of source.matchAll(/\bUse\s*:\s*"([a-z][a-z0-9-]*)(?:\s+[^"]*)?"/g)) {
        const sub = match[1]!;
        const label = sub === 'kb-create' ? 'kb-create' : `kb-create ${sub}`;
        addSurface({
          id: `kb-create:${label}`,
          kind: 'kb-create',
          label,
          summary: `Installer CLI command (${sub})`,
          module: mod.label,
          sourcePath: relSource,
        });
      }
    }
  }

  // 4. Explicit Fastify HTTP routes in `services/*/app/src`
  const servicesRoot = join(root, 'services');
  if (existsSync(servicesRoot)) {
    const routeFiles = walkFiles(
      servicesRoot,
      (rel, name) =>
        rel.includes('/src/routes/') &&
        name.endsWith('.ts') &&
        !name.endsWith('.test.ts') &&
        !name.endsWith('.spec.ts'),
      root,
    );
    for (const filePath of routeFiles) {
      const source = safeReadText(filePath);
      if (!source) {
        continue;
      }
      const relSource = relative(root, filePath).replaceAll('\\', '/');
      const mod = resolveModuleForPath(relSource);
      for (const match of source.matchAll(/\b(?:server|app|fastify)\.(get|post|put|patch|delete)\s*(?:<[\s\S]*?>)?\s*\(\s*['"`](\/[a-zA-Z0-9/_:-]+)['"`]/g)) {
        const method = match[1]!.toUpperCase();
        const routePath = match[2]!;
        addSurface({
          id: `rest:${method} ${routePath}`,
          kind: 'rest',
          label: `${method} ${routePath}`,
          summary: `Service HTTP endpoint`,
          module: mod.label,
          sourcePath: relSource,
        });
      }
    }
  }

  // 5. E2E Playwright specs (`e2e/**/*.spec.{ts,mjs}`)
  const e2eRoot = join(root, 'e2e');
  if (existsSync(e2eRoot)) {
    const specFiles = walkFiles(
      e2eRoot,
      (_rel, name) => name.endsWith('.spec.ts') || name.endsWith('.spec.mjs'),
      root,
    );
    for (const filePath of specFiles) {
      const relSource = relative(root, filePath).replaceAll('\\', '/');
      const mod = resolveModuleForPath(relSource);
      addSurface({
        id: `e2e:${relSource}`,
        kind: 'e2e',
        label: relSource,
        summary: 'Playwright domain E2E spec',
        module: mod.label,
        sourcePath: relSource,
      });
    }
  }

  // Index cases for fast surface-to-case coverage matching
  const explicitCoversMap = new Map<string, Set<string>>();
  const caseTextByCaseId = new Map<string, string>();
  for (const testCase of cases) {
    if (testCase.status === 'historical') {
      continue;
    }
    for (const cover of testCase.covers ?? []) {
      const set = explicitCoversMap.get(cover) ?? new Set<string>();
      set.add(testCase.id);
      explicitCoversMap.set(cover, set);
    }
    const combinedText = [
      testCase.title,
      ...testCase.steps.map((s) => `${s.action} ${s.expected}`),
    ]
      .join('\n')
      .toLowerCase();
    caseTextByCaseId.set(testCase.id, combinedText);
  }

  // Map claim source prefixes to case IDs
  const claimCasesByFile = new Map<string, Set<string>>();
  const claimCasesByDirPrefix = new Map<string, Set<string>>();
  for (const claim of claims) {
    const caseId = claim.stepId.split('.')[0]!;
    const testCase = cases.find((c) => c.id === caseId);
    if (!testCase || testCase.status === 'historical') {
      continue;
    }
    const normSource = claim.source.replaceAll('\\', '/').replace(/^(?:\.\.\/)+/, '');
    const fileSet = claimCasesByFile.get(normSource) ?? new Set<string>();
    fileSet.add(caseId);
    claimCasesByFile.set(normSource, fileSet);

    const segments = normSource.split('/');
    if (segments.length >= 2) {
      const twoSeg = `${segments[0]}/${segments[1]}`;
      const prefixSet = claimCasesByDirPrefix.get(twoSeg) ?? new Set<string>();
      prefixSet.add(caseId);
      claimCasesByDirPrefix.set(twoSeg, prefixSet);
    }
  }

  function containsTokenBounded(haystack: string, needle: string): boolean {
    const trimmed = needle.trim();
    if (!trimmed) {
      return false;
    }
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-z0-9/_@-])${escaped}(?=$|[^a-z0-9_/-])`, 'i');
    return re.test(haystack);
  }

  for (const surface of surfaces) {
    const matched = new Set<string>(explicitCoversMap.get(surface.id) ?? []);

    if (surface.kind === 'e2e') {
      for (const id of claimCasesByFile.get(surface.sourcePath) ?? []) {
        matched.add(id);
      }
    } else if (surface.kind === 'plugin' || surface.kind === 'adapter') {
      const segments = surface.sourcePath.split('/');
      if (segments.length >= 2) {
        const prefix = `${segments[0]}/${segments[1]}`;
        for (const id of claimCasesByDirPrefix.get(prefix) ?? []) {
          matched.add(id);
        }
      }
      const lowerLabel = surface.label.toLowerCase();
      for (const [caseId, text] of caseTextByCaseId) {
        if (containsTokenBounded(text, lowerLabel)) {
          matched.add(caseId);
        }
      }
    } else if (surface.kind === 'cli' || surface.kind === 'kb-create') {
      const needle = surface.label.toLowerCase();
      const pnpmNeedle = needle.startsWith('kb ') ? `pnpm kb ${needle.slice(3)}` : needle;
      for (const [caseId, text] of caseTextByCaseId) {
        if (containsTokenBounded(text, needle) || containsTokenBounded(text, pnpmNeedle)) {
          matched.add(caseId);
        }
      }
    } else if (surface.kind === 'rest') {
      const routePath = surface.label.split(' ')[1]?.toLowerCase() ?? '';
      const staticRoutePrefix = routePath.split('/:')[0] ?? routePath;
      if (staticRoutePrefix.length >= 4) {
        for (const [caseId, text] of caseTextByCaseId) {
          if (
            containsTokenBounded(text, routePath) ||
            containsTokenBounded(text, staticRoutePrefix)
          ) {
            matched.add(caseId);
          }
        }
      }
    }

    surface.coveredByCaseIds = [...matched].sort();
  }

  return surfaces;
}
