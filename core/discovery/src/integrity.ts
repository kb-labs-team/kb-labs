/**
 * @module @kb-labs/core-discovery/integrity
 * SRI integrity computation and parsing for marketplace packages.
 *
 * Packages are verified by a deterministic whole-package tree SHA-256 over all
 * regular files and in-root symlinks (excluding `node_modules` and `.git`).
 */

import * as crypto from 'node:crypto';
import { fs } from './recording-filesystem.js';
import * as path from 'node:path';

const IGNORED_INTEGRITY_DIRS = new Set(['node_modules', '.git']);
const HASH_CONCURRENCY = 32;

function comparePosixPaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isTargetWithinRoot(rootReal: string, resolvedTarget: string): boolean {
  const rel = path.relative(rootReal, resolvedTarget);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

interface TreeEntry {
  relPath: string;
  kind: 'file' | 'symlink';
  absPath: string;
  linkTarget?: string;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await fn(items[index]!, index);
      }
    }),
  );
  return results;
}

async function collectTreeEntries(
  dirPath: string,
  relativePrefix: string,
  rootReal: string,
  output: TreeEntry[],
): Promise<void> {
  const entries = (await fs.listDirectory(dirPath))
    .filter((name) => !IGNORED_INTEGRITY_DIRS.has(name))
    .sort(comparePosixPaths);

  const inspected = await mapWithConcurrency(entries, HASH_CONCURRENCY, async (name) => {
    const absPath = path.join(dirPath, name);
    const relPath = relativePrefix ? path.posix.join(relativePrefix, name) : name;
    const info = await fs.lstat(absPath);
    if (info.isSymbolicLink()) {
      const target = await fs.readlink(absPath);
      const resolvedTarget = path.isAbsolute(target)
        ? path.resolve(target)
        : path.resolve(rootReal, relativePrefix, target);
      if (!isTargetWithinRoot(rootReal, resolvedTarget)) {
        throw new Error(`Package symlink "${relPath}" escapes package root: ${target}`);
      }
      return { kind: 'symlink' as const, relPath, absPath, linkTarget: target };
    }
    if (info.isDirectory()) {
      return { kind: 'dir' as const, relPath, absPath };
    }
    if (info.isFile()) {
      return { kind: 'file' as const, relPath, absPath };
    }
    return null;
  });

  for (const item of inspected) {
    if (!item) {
      continue;
    }
    if (item.kind === 'dir') {
      await collectTreeEntries(item.absPath, item.relPath, rootReal, output);
    } else {
      output.push({
        relPath: item.relPath,
        kind: item.kind,
        absPath: item.absPath,
        ...(item.linkTarget !== undefined ? { linkTarget: item.linkTarget } : {}),
      });
    }
  }
}

/**
 * Compute the SRI integrity string for an arbitrary file.
 *
 * Format: `sha256-<base64>` (SubResource Integrity convention).
 * Throws if the file cannot be read.
 */
export async function computeFileIntegrity(filePath: string): Promise<string> {
  const content = await fs.readFile(filePath);
  const hash = crypto.createHash('sha256').update(content).digest('base64');
  return `sha256-${hash}`;
}

/**
 * Compute the deterministic whole-package tree SRI integrity string across
 * `pkgRoot` (recursively excluding `node_modules` and `.git`).
 *
 * - Requires `package.json` to exist as a regular file.
 * - Rejects symlinks whose resolved target escapes `pkgRoot`.
 * - Feeds `file:${relPath}\0${sha256_hex}\n` for regular files and
 *   `symlink:${relPath}\0${target}\n` for symlinks, sorted by POSIX `relPath`,
 *   into SHA-256 and returns `sha256-<base64>`.
 */
export async function computePackageIntegrity(pkgRoot: string): Promise<string> {
  const pkgJsonPath = path.join(pkgRoot, 'package.json');
  const pkgJsonStat = await fs.lstat(pkgJsonPath);
  if (!pkgJsonStat.isFile() || pkgJsonStat.isSymbolicLink()) {
    throw new Error(`Package root "${pkgRoot}" is missing a regular package.json file`);
  }

  const rootReal = await fs.realpath(pkgRoot);
  const entries: TreeEntry[] = [];
  await collectTreeEntries(pkgRoot, '', rootReal, entries);
  entries.sort((a, b) => comparePosixPaths(a.relPath, b.relPath));

  const chunks = await mapWithConcurrency(entries, HASH_CONCURRENCY, async (entry) => {
    if (entry.kind === 'symlink') {
      const target = entry.linkTarget ?? await fs.readlink(entry.absPath);
      return `symlink:${entry.relPath}\0${target}\n`;
    }
    const bytes = await fs.readFile(entry.absPath);
    const fileDigest = crypto.createHash('sha256').update(bytes).digest('hex');
    return `file:${entry.relPath}\0${fileDigest}\n`;
  });

  const outer = crypto.createHash('sha256');
  for (const chunk of chunks) {
    outer.update(chunk);
  }
  return `sha256-${outer.digest('base64')}`;
}

/**
 * Compute the SRI integrity string for a manifest file (e.g. dist/index.js).
 * Used by CLI discovery to detect when a plugin was rebuilt.
 */
export async function computeManifestIntegrity(manifestPath: string): Promise<string> {
  return computeFileIntegrity(manifestPath);
}

/**
 * Parse an SRI integrity string (e.g. `sha256-<base64>`) into its components.
 * Returns `null` when the value is malformed.
 */
export function parseIntegrity(value: string): { algorithm: string; hash: string } | null {
  const dash = value.indexOf('-');
  if (dash <= 0 || dash === value.length - 1) {
    return null;
  }
  return {
    algorithm: value.slice(0, dash),
    hash: value.slice(dash + 1),
  };
}
