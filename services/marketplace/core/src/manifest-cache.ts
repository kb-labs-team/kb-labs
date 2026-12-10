/**
 * @module @kb-labs/marketplace-core/manifest-cache
 * Read/write .kb/marketplace.manifests.json — cached manifests for fast discovery.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ManifestCache, ManifestCacheEntry } from '@kb-labs/marketplace-contracts';
import { resolveMarketplaceLockPath } from '@kb-labs/core-discovery';

const SCHEMA_VERSION = 'kb.marketplace.manifests/1' as const;

async function cachePath(root: string, scope: 'platform' | 'project', lockPath?: string): Promise<string> {
  return (lockPath ?? await resolveMarketplaceLockPath(root, scope)).replace(/\.lock$/, '.manifests.json');
}

/**
 * Read the manifest cache from disk. Returns null if missing or invalid.
 */
export async function readManifestCache(root: string, scope: 'platform' | 'project' = 'platform', lockPath?: string): Promise<ManifestCache | null> {
  const resolvedPath = await cachePath(root, scope, lockPath);
  try {
    const raw = await fs.readFile(resolvedPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed?.schema !== SCHEMA_VERSION) {return null;}
    return parsed as ManifestCache;
  } catch {
    return null;
  }
}

/**
 * Write the manifest cache atomically (tmp → rename).
 */
export async function writeManifestCache(root: string, cache: ManifestCache, scope: 'platform' | 'project' = 'platform', lockPath?: string): Promise<void> {
  const resolvedPath = await cachePath(root, scope, lockPath);
  const dir = path.dirname(resolvedPath);
  await fs.mkdir(dir, { recursive: true });

  const tmpPath = `${resolvedPath}.tmp.${randomUUID()}`;
  await fs.writeFile(tmpPath, JSON.stringify(cache, null, 2) + '\n', 'utf-8');
  await fs.rename(tmpPath, resolvedPath);
}

/**
 * Create an empty manifest cache.
 */
export function createEmptyManifestCache(): ManifestCache {
  return { schema: SCHEMA_VERSION, entries: {} };
}

/**
 * Set a single entry in the manifest cache and persist.
 */
export async function setCacheEntry(
  root: string,
  packageId: string,
  entry: ManifestCacheEntry,
  scope: 'platform' | 'project' = 'platform',
  lockPath?: string,
): Promise<void> {
  const existing = await readManifestCache(root, scope, lockPath) ?? createEmptyManifestCache();
  existing.entries[packageId] = entry;
  await writeManifestCache(root, existing, scope, lockPath);
}

/**
 * Remove a single entry from the manifest cache and persist.
 */
export async function removeCacheEntry(
  root: string,
  packageId: string,
  scope: 'platform' | 'project' = 'platform',
  lockPath?: string,
): Promise<void> {
  const existing = await readManifestCache(root, scope, lockPath);
  if (!existing || !(packageId in existing.entries)) {return;}
  delete existing.entries[packageId];
  await writeManifestCache(root, existing, scope, lockPath);
}
