#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverDefaultForAdapters } from './resolve-workspace-cli-roots.mjs';

export const CORE_STAND_PACKAGES = Object.freeze([
  '@kb-labs/host-app',
  '@kb-labs/studio-app',
  '@kb-labs/cli-bin',
]);

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function compareCodeUnits(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Strip line (`//`) and block (`/* ... *\/`) comments from JSONC text while
 * leaving double-quoted strings (including URLs like `https://...`) intact.
 */
export function stripJsonComments(text) {
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        i += 1;
      }
      if (i < text.length) {
        i += 2;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Strip trailing commas before `}` or `]` outside double-quoted strings.
 */
export function stripTrailingCommas(text) {
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < text.length) {
    const ch = text[i];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) {
        j += 1;
      }
      if (text[j] === '}' || text[j] === ']') {
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function parseJsonc(text) {
  return JSON.parse(stripTrailingCommas(stripJsonComments(text)));
}

/**
 * Extract the `@kb-labs/<pkg>` name from a package or subpath specifier.
 * Returns null for non-`@kb-labs/*` or malformed specifiers.
 */
export function normalizeKbPackageName(spec) {
  if (typeof spec !== 'string') {
    return null;
  }
  const trimmed = spec.trim();
  if (!trimmed.startsWith('@kb-labs/')) {
    return null;
  }
  const parts = trimmed.split('/');
  if (parts.length < 2 || !parts[1]) {
    return null;
  }
  return `${parts[0]}/${parts[1]}`;
}

export function collectAdapterPackages(config) {
  const adapters = config?.platform?.adapters;
  if (!adapters || typeof adapters !== 'object' || Array.isArray(adapters)) {
    return [];
  }
  const found = new Set();
  for (const value of Object.values(adapters)) {
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
      const normalized = normalizeKbPackageName(entry);
      if (normalized) {
        found.add(normalized);
      }
    }
  }
  return [...found];
}

export function collectLocalMarketplacePlugins(rootDir, lock) {
  const plugins = lock?.plugins;
  if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) {
    return [];
  }
  const resolvedRoot = resolve(rootDir);
  const found = new Set();

  for (const entry of Object.values(plugins)) {
    if (
      !entry
      || typeof entry !== 'object'
      || entry.enabled !== true
      || entry.source !== 'local'
      || typeof entry.link !== 'string'
      || entry.link.trim() === ''
    ) {
      continue;
    }

    const pkgJsonPath = resolve(resolvedRoot, entry.link, 'package.json');
    const rel = relative(resolvedRoot, pkgJsonPath);
    if (rel.startsWith('..') || !existsSync(pkgJsonPath)) {
      continue;
    }

    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      if (typeof pkg?.name === 'string' && pkg.name.trim() !== '') {
        found.add(pkg.name.trim());
      }
    } catch {
      // Ignore unreadable or malformed plugin manifests gracefully.
    }
  }

  return [...found];
}

/**
 * Include workspace adapter packages that declare `defaultFor` in their
 * manifest source so clean checkouts build catalogue defaults required at
 * Host startup (for example `@kb-labs/adapters-openai` for `embeddings`).
 */
export function collectDefaultAdapterPackages(rootDir) {
  return [...discoverDefaultForAdapters(rootDir).keys()];
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    || (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  const hashIndex = trimmed.search(/\s+#/);
  return (hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex)).trim();
}

export function parseWorkspaceGlobs(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const globs = [];
  let inPackages = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inPackages) {
      if (/^packages\s*:/.test(line)) {
        inPackages = true;
      }
      continue;
    }

    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    if (!/^\s/.test(line) && !trimmed.startsWith('-')) {
      break;
    }
    const match = line.match(/^\s*-\s+(.+)$/);
    if (!match) {
      break;
    }
    const value = unquoteYamlScalar(match[1]);
    if (value) {
      globs.push(value);
    }
  }

  return globs;
}

function segmentToRegex(segment) {
  const escaped = segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

function expandPattern(rootDir, pattern) {
  const clean = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean) {
    return [];
  }
  const segments = clean.split('/');
  let current = [rootDir];

  for (const segment of segments) {
    const next = [];
    const hasWildcard = segment.includes('*');
    const regex = hasWildcard ? segmentToRegex(segment) : null;

    for (const dir of current) {
      if (!hasWildcard) {
        const candidate = join(dir, segment);
        if (existsSync(candidate) && isDirectory(candidate)) {
          next.push(candidate);
        }
        continue;
      }

      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git') {
          continue;
        }
        if (!entry.isDirectory() || !regex.test(entry.name)) {
          continue;
        }
        next.push(join(dir, entry.name));
      }
    }

    current = next;
    if (current.length === 0) {
      break;
    }
  }

  return current;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function discoverWorkspacePackages(rootDir) {
  const wsYamlPath = join(rootDir, 'pnpm-workspace.yaml');
  if (!existsSync(wsYamlPath)) {
    throw new Error(`Missing pnpm-workspace.yaml in ${rootDir}`);
  }
  const globs = parseWorkspaceGlobs(readFileSync(wsYamlPath, 'utf8'));
  const includedDirs = new Set();
  const excludedDirs = new Set();

  for (const rawGlob of globs) {
    if (rawGlob.startsWith('!')) {
      for (const dir of expandPattern(rootDir, rawGlob.slice(1))) {
        excludedDirs.add(dir);
      }
    } else {
      for (const dir of expandPattern(rootDir, rawGlob)) {
        includedDirs.add(dir);
      }
    }
  }

  const names = new Set();
  for (const dir of includedDirs) {
    if (excludedDirs.has(dir)) {
      continue;
    }
    const pkgJsonPath = join(dir, 'package.json');
    if (!existsSync(pkgJsonPath)) {
      continue;
    }
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      if (typeof pkg?.name === 'string' && pkg.name.trim() !== '') {
        names.add(pkg.name.trim());
      }
    } catch {
      // Ignore unreadable or malformed package manifests.
    }
  }
  return names;
}

function mergeConfigObjects(base, overlay) {
  if (overlay === null || typeof overlay !== 'object' || Array.isArray(overlay)) {
    return overlay === undefined ? base : overlay;
  }
  const result = (base !== null && typeof base === 'object' && !Array.isArray(base)) ? { ...base } : {};
  for (const [key, value] of Object.entries(overlay)) {
    result[key] = mergeConfigObjects(result[key], value);
  }
  return result;
}

function readConfig(rootDir) {
  let merged = {};
  for (const relPath of ['.kb/kb.config.json', '.kb/kb.config.jsonc', '.kb/kb.config.local.json', '.kb/kb.config.local.jsonc']) {
    const fullPath = join(rootDir, relPath);
    if (existsSync(fullPath)) {
      merged = mergeConfigObjects(merged, parseJsonc(readFileSync(fullPath, 'utf8')));
    }
  }
  return merged;
}

function readMarketplaceLock(rootDir) {
  const lockPath = join(rootDir, '.kb/marketplace.lock');
  if (!existsSync(lockPath)) {
    return {};
  }
  return JSON.parse(readFileSync(lockPath, 'utf8'));
}

export function resolveDevStandPackages(rootDir = DEFAULT_ROOT) {
  const workspacePackages = discoverWorkspacePackages(rootDir);
  const config = readConfig(rootDir);
  const lock = readMarketplaceLock(rootDir);

  const candidates = new Set([
    ...CORE_STAND_PACKAGES,
    ...collectAdapterPackages(config),
    ...collectDefaultAdapterPackages(rootDir),
    ...collectLocalMarketplacePlugins(rootDir, lock),
  ]);

  return [...candidates]
    .filter((name) => workspacePackages.has(name))
    .sort(compareCodeUnits);
}

function parseRootArg(argv) {
  let rootDir = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('--root requires a directory path');
      }
      rootDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      rootDir = resolve(arg.slice('--root='.length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return rootDir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rootDir = parseRootArg(process.argv.slice(2));
  process.stdout.write(`${resolveDevStandPackages(rootDir).join(',')}\n`);
}
