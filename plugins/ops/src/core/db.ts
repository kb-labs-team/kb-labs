import { useDocumentDatabase, type IDocumentDatabase } from '@kb-labs/sdk';
import { OpsError } from '../contracts/errors.js';
import {
  COLLECTIONS,
  type BucketSample,
  type BucketSampleDoc,
  type HostSnapshot,
  type HostSnapshotDoc,
  type OpsIncident,
} from '../contracts/models.js';

let lastDbRef: IDocumentDatabase | null = null;
let ensured = false;

export async function getOpsDb(): Promise<IDocumentDatabase> {
  const docs = useDocumentDatabase();
  if (!docs) {
    throw new OpsError(
      'OPS_DB_UNAVAILABLE',
      '@kb-labs/ops requires a documentDatabase adapter — none is configured on this platform.',
      'Configure a documentDatabase adapter (e.g. SQLite or MongoDB) in kb.config.jsonc.',
    );
  }
  if (docs !== lastDbRef || !ensured) {
    await Promise.all([
      docs.ensureCollection(COLLECTIONS.snapshots, {
        indexes: [{ path: ['hostId', 'collectedAt'] }, { path: 'collectedAt' }],
      }),
      docs.ensureCollection(COLLECTIONS.bucketSamples, {
        indexes: [{ path: ['bucketId', 'collectedAt'] }, { path: 'collectedAt' }],
      }),
      docs.ensureCollection(COLLECTIONS.incidents, {
        indexes: [{ path: 'entityId' }, { path: 'status' }, { path: 'openedAt' }],
      }),
      docs.ensureCollection(COLLECTIONS.eventOutbox, {
        indexes: [{ path: 'requestKey', unique: true }, { path: ['status', 'createdAt'] }],
      }),
    ]);
    lastDbRef = docs;
    ensured = true;
  }
  return docs;
}

export async function saveSnapshot(docs: IDocumentDatabase, snapshot: HostSnapshot): Promise<HostSnapshotDoc> {
  const { id: _ignored, ...rest } = snapshot;
  return docs.insertOne<HostSnapshotDoc>(COLLECTIONS.snapshots, rest as Omit<HostSnapshotDoc, 'id' | 'createdAt' | 'updatedAt'>);
}

export async function getLatestSnapshotForHost(docs: IDocumentDatabase, hostId: string): Promise<HostSnapshotDoc | null> {
  const rows = await docs.find<HostSnapshotDoc>(
    COLLECTIONS.snapshots,
    { hostId: { $eq: hostId } },
    { sort: { collectedAt: -1 }, limit: 1 },
  );
  return rows[0] ?? null;
}

export async function getSnapshotHistory(
  docs: IDocumentDatabase,
  opts: { hostId?: string; sinceIso?: string; limit?: number } = {},
): Promise<HostSnapshotDoc[]> {
  const filter: Record<string, unknown> = {};
  if (opts.hostId) { filter['hostId'] = { $eq: opts.hostId }; }
  if (opts.sinceIso) { filter['collectedAt'] = { $gte: opts.sinceIso }; }
  return docs.find<HostSnapshotDoc>(
    COLLECTIONS.snapshots,
    filter as never,
    { sort: { collectedAt: -1 }, limit: opts.limit ?? 200 },
  );
}

export async function saveBucketSample(docs: IDocumentDatabase, sample: BucketSample): Promise<BucketSampleDoc> {
  const { id: _ignored, ...rest } = sample;
  return docs.insertOne<BucketSampleDoc>(COLLECTIONS.bucketSamples, rest as Omit<BucketSampleDoc, 'id' | 'createdAt' | 'updatedAt'>);
}

export async function getBucketHistory(
  docs: IDocumentDatabase,
  opts: { bucketId?: string; sinceIso?: string; limit?: number } = {},
): Promise<BucketSampleDoc[]> {
  const filter: Record<string, unknown> = {};
  if (opts.bucketId) { filter['bucketId'] = { $eq: opts.bucketId }; }
  if (opts.sinceIso) { filter['collectedAt'] = { $gte: opts.sinceIso }; }
  return docs.find<BucketSampleDoc>(
    COLLECTIONS.bucketSamples,
    filter as never,
    { sort: { collectedAt: -1 }, limit: opts.limit ?? 200 },
  );
}

export async function listIncidents(
  docs: IDocumentDatabase,
  opts: { status?: 'open' | 'resolved'; limit?: number } = {},
): Promise<OpsIncident[]> {
  const filter: Record<string, unknown> = {};
  if (opts.status) { filter['status'] = { $eq: opts.status }; }
  return docs.find<OpsIncident>(
    COLLECTIONS.incidents,
    filter as never,
    { sort: { openedAt: -1 }, limit: opts.limit ?? 100 },
  );
}

export async function pruneOlderThan(
  docs: IDocumentDatabase,
  cutoffIso: string,
): Promise<{ snapshotsDeleted: number; bucketSamplesDeleted: number; incidentsDeleted: number }> {
  const [snapshotsDeleted, bucketSamplesDeleted, incidentsDeleted] = await Promise.all([
    docs.deleteMany<HostSnapshotDoc>(COLLECTIONS.snapshots, { collectedAt: { $lt: cutoffIso } } as never),
    docs.deleteMany<BucketSampleDoc>(COLLECTIONS.bucketSamples, { collectedAt: { $lt: cutoffIso } } as never),
    docs.deleteMany<OpsIncident>(
      COLLECTIONS.incidents,
      { status: { $eq: 'resolved' }, resolvedAt: { $lt: cutoffIso } } as never,
    ),
  ]);
  return { snapshotsDeleted, bucketSamplesDeleted, incidentsDeleted };
}
