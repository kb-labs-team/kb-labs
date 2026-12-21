/**
 * @module @kb-labs/core-discovery/integrity
 * SRI integrity computation and parsing for marketplace packages.
 *
 * Packages are verified by a deterministic whole-package tree SHA-256 over all
 * regular files and in-root symlinks (excluding `node_modules` and `.git`).
 */

import * as crypto from 'node:crypto';
import * as nativeFs from 'node:fs/promises';
import { fs } from './recording-filesystem.js';
import * as path from 'node:path';

const IGNORED_INTEGRITY_DIRS = new Set(['node_modules', '.git']);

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
}

async function collectTreeEntries(
  dirPath: string,
  relativePrefix: string,
  rootReal: string,
  output: TreeEntry[],
): Promise<void> {
  const entries = await fs.listDirectory(dirPath);
  entries.sort(comparePosixPaths);
  for (const name of entries) {
    if (IGNORED_INTEGRITY_DIRS.has(name)) {
      continue;
    }
    const absPath = path.join(dirPath, name);
    const relPath = relativePrefix ? path.posix.join(relativePrefix, name) : name;
    const info = await nativeFs.lstat(absPath);
    if (info.isSymbolicLink()) {
      const target = await nativeFs.readlink(absPath);
      const resolvedTarget = path.isAbsolute(target)
        ? path.resolve(target)
        : path.resolve(rootReal, relativePrefix, target);
      if (!isTargetWithinRoot(rootReal, resolvedTarget)) {
        throw new Error(`Package symlink "${relPath}" escapes package root: ${target}`);
      }
      output.push({ relPath, kind: 'symlink', absPath });
    } else if (info.isDirectory()) {
      await collectTreeEntries(absPath, relPath, rootReal, output);
    } else if (info.isFile()) {
      output.push({ relPath, kind: 'file', absPath });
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
  const pkgJsonStat = await nativeFs.lstat(pkgJsonPath);
  if (!pkgJsonStat.isFile() || pkgJsonStat.isSymbolicLink()) {
    throw new Error(`Package root "${pkgRoot}" is missing a regular package.json file`);
  }

  const rootReal = await nativeFs.realpath(pkgRoot);
  const entries: TreeEntry[] = [];
  await collectTreeEntries(pkgRoot, '', rootReal, entries);
  entries.sort((a, b) => comparePosixPaths(a.relPath, b.relPath));

  const outer = crypto.createHash('sha256');
  for (const entry of entries) {
    if (entry.kind === 'symlink') {
      const target = await nativeFs.readlink(entry.absPath);
      outer.update(`symlink:${entry.relPath}\0${target}\n`);
    } else {
      const bytes = await fs.readFile(entry.absPath);
      const fileDigest = crypto.createHash('sha256').update(bytes).digest('hex');
      outer.update(`file:${entry.relPath}\0${fileDigest}\n`);
    }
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
