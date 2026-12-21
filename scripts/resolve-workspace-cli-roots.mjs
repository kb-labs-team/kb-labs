#!/usr/bin/env node
// Prints the workspace CLI/release root packages and all built-in adapters
// (configured in .kb/kb.config.jsonc or declaring defaultFor in a manifest)
// as a single sorted comma-separated line.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRepoRoot = fileURLToPath(new URL('..', import.meta.url));

function stripJsonc(source) {
  const withoutComments = source.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    match => (match.startsWith('"') ? match : ''),
  );
  return withoutComments.replace(
    /"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g,
    match => (match.startsWith('"') ? match : ''),
  );
}

function normalizeWorkspacePackageName(specifier) {
  if (typeof specifier !== 'string' || !specifier.startsWith('@kb-labs/')) return undefined;
  const parts = specifier.split('/');
  if (parts.length < 2 || !parts[1]) return undefined;
  return `${parts[0]}/${parts[1]}`;
}

export function discoverDefaultForAdapters(repoRoot = defaultRepoRoot) {
  const adaptersDir = path.join(repoRoot, 'adapters');
  const results = new Map();
  let entries;
  try {
    entries = readdirSync(adaptersDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const adapterRoot = path.join(adaptersDir, entry.name);
    const srcDir = path.join(adapterRoot, 'src');
    let srcFiles;
    try {
      srcFiles = readdirSync(srcDir);
    } catch {
      continue;
    }

    const slots = new Set();
    for (const file of srcFiles) {
      if (!/manifest.*\.ts$/i.test(file) || /\.(?:test|spec)\.ts$/i.test(file)) continue;
      const content = readFileSync(path.join(srcDir, file), 'utf8');
      const blockMatch = content.match(/\bdefaultFor\s*:\s*\{([^}]*)\}/s);
      if (!blockMatch) continue;
      const keyMatches = blockMatch[1].matchAll(/(?:^|,)\s*(['"]?)([A-Za-z_$][A-Za-z0-9_$]*)\1\s*:/g);
      for (const match of keyMatches) slots.add(match[2]);
    }

    if (slots.size === 0) continue;
    const pkg = JSON.parse(readFileSync(path.join(adapterRoot, 'package.json'), 'utf8'));
    if (typeof pkg.name !== 'string' || pkg.name.length === 0) {
      throw new Error(`adapters/${entry.name}/package.json must define a non-empty name`);
    }
    results.set(pkg.name, [...slots].sort());
  }

  return results;
}

export function readConfiguredWorkspaceAdapters(repoRoot = defaultRepoRoot) {
  const kbConfigPath = path.join(repoRoot, '.kb', 'kb.config.jsonc');
  const config = JSON.parse(stripJsonc(readFileSync(kbConfigPath, 'utf8')));
  const adapters = config?.platform?.adapters;
  if (!adapters || typeof adapters !== 'object' || Array.isArray(adapters)) {
    throw new Error('.kb/kb.config.jsonc must define platform.adapters');
  }
  const packages = new Set();
  for (const value of Object.values(adapters)) {
    const normalized = normalizeWorkspacePackageName(value);
    if (normalized) packages.add(normalized);
  }
  return [...packages].sort();
}

export function resolveWorkspaceCliRoots({ repoRoot = defaultRepoRoot, seedPackages = [] } = {}) {
  const roots = new Set();
  for (const pkg of seedPackages) {
    const trimmed = typeof pkg === 'string' ? pkg.trim() : '';
    if (trimmed) roots.add(trimmed);
  }
  for (const pkg of readConfiguredWorkspaceAdapters(repoRoot)) {
    roots.add(pkg);
  }
  for (const pkg of discoverDefaultForAdapters(repoRoot).keys()) {
    roots.add(pkg);
  }
  return [...roots].sort();
}

function main(argv) {
  try {
    const roots = resolveWorkspaceCliRoots({ repoRoot: defaultRepoRoot, seedPackages: argv });
    process.stdout.write(`${roots.join(',')}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
