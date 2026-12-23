/**
 * Persistence layer for the Release Manager Control Plane.
 *
 * Uses the platform `documentDatabase` adapter (`useDocumentDatabase()`) with
 * collections `release_published_versions`, `release_channel_pointers`, and
 * `release_ci_runs`. Falls back cleanly to `.kb/release/registry-cache.json`
 * when invoked in standalone CLI mode without a configured DB adapter.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  useDocumentDatabase,
  type BaseDocument,
  type IDocumentDatabase,
} from '@kb-labs/sdk';
import {
  RELEASE_COLLECTIONS,
  type ChannelPointerRecord,
  type PublishedVersionChannel,
  type PublishedVersionRecord,
  type ReleaseCiRunRecord,
} from '../contracts/schema/versions.schema.js';

export type RegistryStoreSource = 'db' | 'file-cache';

export interface RegistryStoreOptions {
  repoRoot: string;
  /** Optional explicit DB handle (useful for tests or callers outside request scope). */
  db?: IDocumentDatabase | null;
}

type PublishedVersionDoc = PublishedVersionRecord & BaseDocument;
type ChannelPointerDoc = Omit<ChannelPointerRecord, 'updatedAt'> & {
  channelUpdatedAt: string;
} & BaseDocument;
type ReleaseCiRunDoc = Omit<ReleaseCiRunRecord, 'createdAt' | 'updatedAt'> & {
  runCreatedAt: string;
  runUpdatedAt: string;
} & BaseDocument;

interface RegistryFileCache {
  schema: 'kb.release-registry-cache/1';
  syncedAt: string | null;
  versions: PublishedVersionRecord[];
  channels: ChannelPointerRecord[];
  runs: ReleaseCiRunRecord[];
}

const ensuredDbs = new WeakSet<IDocumentDatabase>();

function resolveDb(opts: RegistryStoreOptions): IDocumentDatabase | null {
  if ('db' in opts) {
    return opts.db ?? null;
  }
  try {
    return useDocumentDatabase() ?? null;
  } catch {
    return null;
  }
}

async function ensureCollections(db: IDocumentDatabase): Promise<void> {
  if (ensuredDbs.has(db)) {
    return;
  }
  await Promise.all([
    db.ensureCollection(RELEASE_COLLECTIONS.publishedVersions, {
      indexes: [{ path: 'version' }, { path: 'channel' }, { path: 'publishedAt' }],
    }),
    db.ensureCollection(RELEASE_COLLECTIONS.channelPointers, {
      indexes: [{ path: 'channel' }],
    }),
    db.ensureCollection(RELEASE_COLLECTIONS.ciRuns, {
      indexes: [{ path: 'runId' }, { path: 'trainId' }, { path: 'version' }, { path: 'runCreatedAt' }],
    }),
  ]);
  ensuredDbs.add(db);
}

export function registryCachePath(repoRoot: string): string {
  return join(repoRoot, '.kb', 'release', 'registry-cache.json');
}

function readFileCache(repoRoot: string): RegistryFileCache {
  const filePath = registryCachePath(repoRoot);
  if (!existsSync(filePath)) {
    return {
      schema: 'kb.release-registry-cache/1',
      syncedAt: null,
      versions: [],
      channels: [],
      runs: [],
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as Partial<RegistryFileCache>;
    return {
      schema: 'kb.release-registry-cache/1',
      syncedAt: typeof parsed.syncedAt === 'string' ? parsed.syncedAt : null,
      versions: Array.isArray(parsed.versions) ? parsed.versions : [],
      channels: Array.isArray(parsed.channels) ? parsed.channels : [],
      runs: Array.isArray(parsed.runs) ? parsed.runs : [],
    };
  } catch {
    return {
      schema: 'kb.release-registry-cache/1',
      syncedAt: null,
      versions: [],
      channels: [],
      runs: [],
    };
  }
}

function writeFileCache(repoRoot: string, cache: RegistryFileCache): void {
  const filePath = registryCachePath(repoRoot);
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(cache, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, filePath);
}

function stripDocMeta<T extends BaseDocument>(doc: T): Omit<T, 'id' | 'createdAt' | 'updatedAt'> {
  const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = doc;
  return rest;
}

function latestSyncedAt(items: Array<{ syncedAt?: string; updatedAt?: string }>): string | null {
  let latest: string | null = null;
  for (const item of items) {
    const ts = item.syncedAt ?? item.updatedAt;
    if (ts && (!latest || ts > latest)) {
      latest = ts;
    }
  }
  return latest;
}

export async function upsertPublishedVersions(
  opts: RegistryStoreOptions,
  versions: PublishedVersionRecord[],
): Promise<{ source: RegistryStoreSource; count: number }> {
  const db = resolveDb(opts);
  if (db) {
    await ensureCollections(db);
    for (const record of versions) {
      const existing = await db.find<PublishedVersionDoc>(
        RELEASE_COLLECTIONS.publishedVersions,
        { version: { $eq: record.version }, scope: { $eq: record.scope } },
        { limit: 1 },
      );
      if (existing[0]) {
        const merged: PublishedVersionRecord = {
          ...stripDocMeta(existing[0]),
          ...record,
          artifacts: {
            ...(existing[0].artifacts ?? {}),
            ...(record.artifacts ?? {}),
          },
        };
        await db.updateById<PublishedVersionDoc>(
          RELEASE_COLLECTIONS.publishedVersions,
          existing[0].id,
          { $set: merged },
        );
      } else {
        await db.insertOne<PublishedVersionDoc>(
          RELEASE_COLLECTIONS.publishedVersions,
          record as Omit<PublishedVersionDoc, 'id' | 'createdAt' | 'updatedAt'>,
        );
      }
    }
    return { source: 'db', count: versions.length };
  }

  const cache = readFileCache(opts.repoRoot);
  const byKey = new Map<string, PublishedVersionRecord>();
  for (const existing of cache.versions) {
    byKey.set(`${existing.scope}:${existing.version}`, existing);
  }
  for (const record of versions) {
    const key = `${record.scope}:${record.version}`;
    const prev = byKey.get(key);
    byKey.set(
      key,
      prev
        ? { ...prev, ...record, artifacts: { ...(prev.artifacts ?? {}), ...(record.artifacts ?? {}) } }
        : record,
    );
  }
  cache.versions = Array.from(byKey.values()).sort((a, b) =>
    a.publishedAt < b.publishedAt ? 1 : -1,
  );
  cache.syncedAt = latestSyncedAt(cache.versions) ?? cache.syncedAt;
  writeFileCache(opts.repoRoot, cache);
  return { source: 'file-cache', count: versions.length };
}

export async function listPublishedVersions(
  opts: RegistryStoreOptions,
  query: { channel?: PublishedVersionChannel; scope?: string; limit?: number } = {},
): Promise<{
  versions: PublishedVersionRecord[];
  syncedAt: string | null;
  source: RegistryStoreSource;
}> {
  const db = resolveDb(opts);
  if (db) {
    await ensureCollections(db);
    const filter: Record<string, unknown> = {};
    if (query.channel) {
      filter['channel'] = { $eq: query.channel };
    }
    if (query.scope) {
      filter['scope'] = { $eq: query.scope };
    }
    const rows = await db.find<PublishedVersionDoc>(
      RELEASE_COLLECTIONS.publishedVersions,
      filter as never,
      { sort: { publishedAt: -1 }, limit: query.limit ?? 100 },
    );
    const versions = rows.map((row) => stripDocMeta(row) as PublishedVersionRecord);
    return {
      versions,
      syncedAt: latestSyncedAt(versions),
      source: 'db',
    };
  }

  const cache = readFileCache(opts.repoRoot);
  let versions = cache.versions;
  if (query.channel) {
    versions = versions.filter((v) => v.channel === query.channel);
  }
  if (query.scope) {
    versions = versions.filter((v) => v.scope === query.scope);
  }
  if (query.limit !== undefined) {
    versions = versions.slice(0, query.limit);
  }
  return {
    versions,
    syncedAt: cache.syncedAt ?? latestSyncedAt(versions),
    source: 'file-cache',
  };
}

function toChannelDoc(pointer: ChannelPointerRecord): Omit<ChannelPointerDoc, 'id' | 'createdAt' | 'updatedAt'> {
  const { updatedAt, ...rest } = pointer;
  return { ...rest, channelUpdatedAt: updatedAt };
}

function fromChannelDoc(doc: ChannelPointerDoc): ChannelPointerRecord {
  const { channelUpdatedAt, ...rest } = stripDocMeta(doc);
  return { ...rest, updatedAt: channelUpdatedAt };
}

function toCiRunDoc(run: ReleaseCiRunRecord): Omit<ReleaseCiRunDoc, 'id' | 'createdAt' | 'updatedAt'> {
  const { createdAt, updatedAt, ...rest } = run;
  return { ...rest, runCreatedAt: createdAt, runUpdatedAt: updatedAt };
}

function fromCiRunDoc(doc: ReleaseCiRunDoc): ReleaseCiRunRecord {
  const { runCreatedAt, runUpdatedAt, ...rest } = stripDocMeta(doc);
  return { ...rest, createdAt: runCreatedAt, updatedAt: runUpdatedAt };
}

export async function upsertChannelPointers(
  opts: RegistryStoreOptions,
  pointers: ChannelPointerRecord[],
): Promise<{ source: RegistryStoreSource; count: number }> {
  const db = resolveDb(opts);
  if (db) {
    await ensureCollections(db);
    for (const pointer of pointers) {
      const existing = await db.find<ChannelPointerDoc>(
        RELEASE_COLLECTIONS.channelPointers,
        { channel: { $eq: pointer.channel } },
        { limit: 1 },
      );
      if (existing[0]) {
        const previousVersion =
          existing[0].currentVersion !== pointer.currentVersion
            ? existing[0].currentVersion
            : pointer.previousVersion ?? existing[0].previousVersion;
        const next: ChannelPointerRecord = {
          ...pointer,
          ...(previousVersion ? { previousVersion } : {}),
        };
        await db.updateById<ChannelPointerDoc>(
          RELEASE_COLLECTIONS.channelPointers,
          existing[0].id,
          { $set: toChannelDoc(next) },
        );
      } else {
        await db.insertOne<ChannelPointerDoc>(
          RELEASE_COLLECTIONS.channelPointers,
          toChannelDoc(pointer),
        );
      }
    }
    return { source: 'db', count: pointers.length };
  }

  const cache = readFileCache(opts.repoRoot);
  const byChannel = new Map<string, ChannelPointerRecord>();
  for (const existing of cache.channels) {
    byChannel.set(existing.channel, existing);
  }
  for (const pointer of pointers) {
    const prev = byChannel.get(pointer.channel);
    const previousVersion =
      prev && prev.currentVersion !== pointer.currentVersion
        ? prev.currentVersion
        : pointer.previousVersion ?? prev?.previousVersion;
    byChannel.set(pointer.channel, {
      ...pointer,
      ...(previousVersion ? { previousVersion } : {}),
    });
  }
  cache.channels = Array.from(byChannel.values()).sort((a, b) =>
    a.channel.localeCompare(b.channel),
  );
  cache.syncedAt = latestSyncedAt(cache.channels) ?? cache.syncedAt;
  writeFileCache(opts.repoRoot, cache);
  return { source: 'file-cache', count: pointers.length };
}

export async function listChannelPointers(
  opts: RegistryStoreOptions,
): Promise<{
  pointers: ChannelPointerRecord[];
  source: RegistryStoreSource;
}> {
  const db = resolveDb(opts);
  if (db) {
    await ensureCollections(db);
    const rows = await db.find<ChannelPointerDoc>(
      RELEASE_COLLECTIONS.channelPointers,
      {} as never,
      { limit: 20 },
    );
    return {
      pointers: rows.map((row) => fromChannelDoc(row)),
      source: 'db',
    };
  }
  const cache = readFileCache(opts.repoRoot);
  return { pointers: cache.channels, source: 'file-cache' };
}

export async function upsertCiRuns(
  opts: RegistryStoreOptions,
  runs: ReleaseCiRunRecord[],
): Promise<{ source: RegistryStoreSource; count: number }> {
  const db = resolveDb(opts);
  if (db) {
    await ensureCollections(db);
    for (const run of runs) {
      const existing = await db.find<ReleaseCiRunDoc>(
        RELEASE_COLLECTIONS.ciRuns,
        { runId: { $eq: run.runId } },
        { limit: 1 },
      );
      if (existing[0]) {
        const merged: ReleaseCiRunRecord = { ...fromCiRunDoc(existing[0]), ...run };
        await db.updateById<ReleaseCiRunDoc>(
          RELEASE_COLLECTIONS.ciRuns,
          existing[0].id,
          { $set: toCiRunDoc(merged) },
        );
      } else {
        await db.insertOne<ReleaseCiRunDoc>(
          RELEASE_COLLECTIONS.ciRuns,
          toCiRunDoc(run),
        );
      }
    }
    return { source: 'db', count: runs.length };
  }

  const cache = readFileCache(opts.repoRoot);
  const byId = new Map<string, ReleaseCiRunRecord>();
  for (const existing of cache.runs) {
    byId.set(existing.runId, existing);
  }
  for (const run of runs) {
    const prev = byId.get(run.runId);
    byId.set(run.runId, prev ? { ...prev, ...run } : run);
  }
  cache.runs = Array.from(byId.values()).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  writeFileCache(opts.repoRoot, cache);
  return { source: 'file-cache', count: runs.length };
}

export async function listCiRuns(
  opts: RegistryStoreOptions,
  query: { workflow?: string; version?: string; trainId?: string; limit?: number } = {},
): Promise<{
  runs: ReleaseCiRunRecord[];
  source: RegistryStoreSource;
}> {
  const db = resolveDb(opts);
  if (db) {
    await ensureCollections(db);
    const filter: Record<string, unknown> = {};
    if (query.workflow) {
      filter['workflow'] = { $eq: query.workflow };
    }
    if (query.version) {
      filter['version'] = { $eq: query.version };
    }
    if (query.trainId) {
      filter['trainId'] = { $eq: query.trainId };
    }
    const rows = await db.find<ReleaseCiRunDoc>(
      RELEASE_COLLECTIONS.ciRuns,
      filter as never,
      { sort: { runCreatedAt: -1 }, limit: query.limit ?? 50 },
    );
    return {
      runs: rows.map((row) => fromCiRunDoc(row)),
      source: 'db',
    };
  }

  const cache = readFileCache(opts.repoRoot);
  let runs = cache.runs;
  if (query.workflow) {
    runs = runs.filter((r) => r.workflow === query.workflow);
  }
  if (query.version) {
    runs = runs.filter((r) => r.version === query.version);
  }
  if (query.trainId) {
    runs = runs.filter((r) => r.trainId === query.trainId);
  }
  if (query.limit !== undefined) {
    runs = runs.slice(0, query.limit);
  }
  return { runs, source: 'file-cache' };
}
