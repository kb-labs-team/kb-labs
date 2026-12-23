import { useDocumentDatabase, type IDocumentDatabase } from '@kb-labs/sdk';
import {
  COLLECTIONS,
  FinopsError,
  type CiRepoSnapshot,
  type CiRepoSnapshotDoc,
  type FinopsAnomaly,
  type FinopsAnomalyDoc,
  type PaymentRecord,
  type PaymentRecordDoc,
} from '../contracts/index.js';

let lastDbRef: IDocumentDatabase | null = null;
let ensured = false;

export async function getFinopsDb(): Promise<IDocumentDatabase> {
  const docs = useDocumentDatabase();
  if (!docs) {
    throw new FinopsError(
      'FINOPS_DB_UNAVAILABLE',
      '@kb-labs/finops requires a documentDatabase adapter — none is configured on this platform.',
      'Configure a documentDatabase adapter (e.g. SQLite or MongoDB) in kb.config.jsonc.',
    );
  }
  if (docs !== lastDbRef || !ensured) {
    await Promise.all([
      docs.ensureCollection(COLLECTIONS.paymentRecords, {
        indexes: [{ path: ['itemId', 'paidAt'] }, { path: 'paidAt' }],
      }),
      docs.ensureCollection(COLLECTIONS.ciSnapshots, {
        indexes: [{ path: ['repoId', 'collectedAt'] }, { path: 'collectedAt' }],
      }),
      docs.ensureCollection(COLLECTIONS.anomalies, {
        indexes: [{ path: 'entityId' }, { path: 'severity' }, { path: 'detectedAt' }],
      }),
    ]);
    lastDbRef = docs;
    ensured = true;
  }
  return docs;
}

export async function insertPaymentRecord(docs: IDocumentDatabase, record: PaymentRecord): Promise<PaymentRecordDoc> {
  const { id: _ignored, ...rest } = record;
  return docs.insertOne<PaymentRecordDoc>(
    COLLECTIONS.paymentRecords,
    rest as Omit<PaymentRecordDoc, 'id' | 'createdAt' | 'updatedAt'>,
  );
}

export async function listPaymentRecords(docs: IDocumentDatabase, limit = 200): Promise<PaymentRecordDoc[]> {
  return docs.find<PaymentRecordDoc>(COLLECTIONS.paymentRecords, {}, { sort: { paidAt: -1 }, limit });
}

export async function saveCiSnapshot(docs: IDocumentDatabase, snapshot: CiRepoSnapshot): Promise<CiRepoSnapshotDoc> {
  const { id: _ignored, ...rest } = snapshot;
  return docs.insertOne<CiRepoSnapshotDoc>(
    COLLECTIONS.ciSnapshots,
    rest as Omit<CiRepoSnapshotDoc, 'id' | 'createdAt' | 'updatedAt'>,
  );
}

export async function getLatestCiSnapshot(docs: IDocumentDatabase, repoId: string): Promise<CiRepoSnapshotDoc | null> {
  const rows = await docs.find<CiRepoSnapshotDoc>(
    COLLECTIONS.ciSnapshots,
    { repoId: { $eq: repoId } },
    { sort: { collectedAt: -1 }, limit: 1 },
  );
  return rows[0] ?? null;
}

export async function replaceAnomalies(docs: IDocumentDatabase, anomalies: FinopsAnomaly[]): Promise<void> {
  await docs.deleteMany<FinopsAnomalyDoc>(COLLECTIONS.anomalies, {});
  for (const anomaly of anomalies) {
    const { id: _ignored, ...rest } = anomaly;
    await docs.insertOne<FinopsAnomalyDoc>(
      COLLECTIONS.anomalies,
      rest as Omit<FinopsAnomalyDoc, 'id' | 'createdAt' | 'updatedAt'>,
    );
  }
}

export async function listStoredAnomalies(docs: IDocumentDatabase, limit = 100): Promise<FinopsAnomalyDoc[]> {
  return docs.find<FinopsAnomalyDoc>(COLLECTIONS.anomalies, {}, { sort: { detectedAt: -1 }, limit });
}

export async function pruneOldCiSnapshots(docs: IDocumentDatabase, retentionDays: number, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  return docs.deleteMany<CiRepoSnapshotDoc>(COLLECTIONS.ciSnapshots, { collectedAt: { $lt: cutoff } });
}
