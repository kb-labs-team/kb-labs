/**
 * Incremental document sync — add / update / delete specific paths in an index
 * without a full rebuild. Operates on both the vector store (namespace=indexId)
 * and the persisted manifest (BM25 corpus + bookkeeping).
 */

import { toMindCollection, type MindServices } from './services';
import { assertSafeRelativePath, readSafeWorkspaceTextFile } from './path-policy';
import type { Chunk, IndexManifest } from './types';
import { hashContent } from './types';
import { type ChunkOptions } from './ingest/chunk';
import { chunkFile } from './ingest/structural';
import { embedChunks } from './ingest/embed';
import { loadManifest, saveManifest } from './index-store';

export interface SyncOptions {
  indexId: string;
  /** Workspace root that source paths are resolved against. */
  cwd: string;
  chunk: ChunkOptions;
  ast: boolean;
  now: string;
}

export interface SyncCounts {
  added: number;
  updated: number;
  deleted: number;
}

/** Remove all chunks for the given paths from vector store + manifest. */
async function removePaths(
  manifest: IndexManifest,
  paths: Set<string>,
  services: MindServices,
  indexId: string,
): Promise<number> {
  const removedIds = manifest.chunks.filter((c) => paths.has(c.path)).map((c) => c.id);
  if (removedIds.length > 0) {
    await services.vectorStore.delete(removedIds, toMindCollection(indexId));
  }
  manifest.chunks = manifest.chunks.filter((c) => !paths.has(c.path));
  for (const p of paths) {
    delete manifest.files[p];
  }
  return removedIds.length;
}

/** Chunk + embed + upsert the given paths into the index. */
async function addPaths(
  manifest: IndexManifest,
  paths: string[],
  services: MindServices,
  opts: SyncOptions,
): Promise<Set<string>> {
  const newChunks: Chunk[] = [];
  const indexedPaths = new Set<string>();
  for (const filePath of paths) {
    const content = await readSafeWorkspaceTextFile(opts.cwd, filePath);
    if (content === null) {
      continue;
    }
    const chunks = chunkFile(filePath, content, opts.chunk, opts.ast);
    if (chunks.length === 0) {
      continue;
    }
    newChunks.push(...chunks);
    manifest.files[filePath] = { chunks: chunks.length, indexedAt: opts.now, hash: hashContent(content) };
    indexedPaths.add(filePath);
  }

  if (newChunks.length > 0) {
    const records = await embedChunks(newChunks, services.embeddings);
    await services.vectorStore.upsert(records, toMindCollection(opts.indexId));
    manifest.chunks.push(...newChunks);
  }
  return indexedPaths;
}

export async function syncAdd(paths: string[], services: MindServices, opts: SyncOptions): Promise<SyncCounts> {
  for (const p of paths) {
    assertSafeRelativePath(p, 'path');
  }
  const manifest = await loadManifest(services.storage, opts.indexId);
  // Treat re-adding an existing path as an update (replace its chunks).
  const existing = new Set(paths.filter((p) => Object.hasOwn(manifest.files, p)));
  await removePaths(manifest, existing, services, opts.indexId);
  const indexed = await addPaths(manifest, paths, services, opts);
  manifest.updatedAt = opts.now;
  await saveManifest(services.storage, manifest);
  let added = 0;
  let updated = 0;
  for (const p of indexed) {
    if (existing.has(p)) {
      updated++;
    } else {
      added++;
    }
  }
  return { added, updated, deleted: 0 };
}

export async function syncUpdate(paths: string[], services: MindServices, opts: SyncOptions): Promise<SyncCounts> {
  for (const p of paths) {
    assertSafeRelativePath(p, 'path');
  }
  const manifest = await loadManifest(services.storage, opts.indexId);
  await removePaths(manifest, new Set(paths), services, opts.indexId);
  const indexed = await addPaths(manifest, paths, services, opts);
  manifest.updatedAt = opts.now;
  await saveManifest(services.storage, manifest);
  return { added: 0, updated: indexed.size, deleted: 0 };
}

export async function syncDelete(paths: string[], services: MindServices, opts: SyncOptions): Promise<SyncCounts> {
  for (const p of paths) {
    assertSafeRelativePath(p, 'path');
  }
  const manifest = await loadManifest(services.storage, opts.indexId);
  const deleted = await removePaths(manifest, new Set(paths), services, opts.indexId);
  manifest.updatedAt = opts.now;
  await saveManifest(services.storage, manifest);
  return { added: 0, updated: 0, deleted };
}
