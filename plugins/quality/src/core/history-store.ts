import type { BaseDocument, IDocumentDatabase } from '@kb-labs/sdk';
import {
  QUALITY_HISTORY_COLLECTION,
  QUALITY_HISTORY_MAX_ENTRIES,
  type HistoryResponse,
  type QualityTrendPoint,
  type TrackBHistoryEntry,
} from '../contracts/index.js';

interface HistoryDoc extends BaseDocument, TrackBHistoryEntry {
  id: string;
  createdAt: number;
  updatedAt: number;
}

const ensuredDatabases = new WeakSet<IDocumentDatabase>();

async function ensureHistoryCollection(db: IDocumentDatabase): Promise<void> {
  if (ensuredDatabases.has(db)) {
    return;
  }
  try {
    await db.ensureCollection(QUALITY_HISTORY_COLLECTION, {
      indexes: [
        { path: ['branch', 'commitSha'] },
        { path: 'timestamp' },
      ],
    });
    ensuredDatabases.add(db);
  } catch {
    // Allow databases without DDL privilege or NoOp stubs to fail open gracefully.
  }
}

function toTrackBEntry(doc: HistoryDoc): TrackBHistoryEntry {
  return {
    id: doc.id,
    branch: doc.branch,
    commitSha: doc.commitSha,
    timestamp: doc.timestamp,
    prodLines: doc.prodLines,
    testLines: doc.testLines,
    filesOverBudget: doc.filesOverBudget,
    debtRemaining: doc.debtRemaining,
    violationsTotal: doc.violationsTotal,
    standardsBreached: doc.standardsBreached,
  };
}

export async function recordTrackBHistory(
  db: IDocumentDatabase | undefined,
  entry: TrackBHistoryEntry,
): Promise<void> {
  if (!db || !entry.commitSha || !entry.branch) {
    return;
  }
  try {
    await ensureHistoryCollection(db);
    await db.updateOne<HistoryDoc>(
      QUALITY_HISTORY_COLLECTION,
      {
        branch: entry.branch,
        commitSha: entry.commitSha,
      },
      {
        $set: {
          branch: entry.branch,
          commitSha: entry.commitSha,
          timestamp: entry.timestamp,
          prodLines: entry.prodLines,
          testLines: entry.testLines,
          filesOverBudget: entry.filesOverBudget,
          debtRemaining: entry.debtRemaining,
          violationsTotal: entry.violationsTotal,
          standardsBreached: entry.standardsBreached,
        },
      },
      { upsert: true },
    );

    const total = await db.count<HistoryDoc>(QUALITY_HISTORY_COLLECTION, {});
    if (total > QUALITY_HISTORY_MAX_ENTRIES) {
      const stale = await db.find<HistoryDoc>(
        QUALITY_HISTORY_COLLECTION,
        {},
        {
          sort: { timestamp: -1 },
          skip: QUALITY_HISTORY_MAX_ENTRIES,
          limit: total - QUALITY_HISTORY_MAX_ENTRIES,
        },
      );
      for (const doc of stale) {
        await db.deleteById(QUALITY_HISTORY_COLLECTION, doc.id);
      }
    }
  } catch {
    // History ledger writes are best-effort so read paths never fail if DB is unavailable.
  }
}

export async function getTrackBHistory(
  db: IDocumentDatabase | undefined,
  options?: { branch?: string; limit?: number },
): Promise<HistoryResponse> {
  const branch = options?.branch?.trim() || undefined;
  const limit = Math.max(1, Math.min(QUALITY_HISTORY_MAX_ENTRIES, options?.limit ?? 100));

  if (!db) {
    return { ...(branch ? { branch } : {}), entries: [] };
  }

  try {
    await ensureHistoryCollection(db);
    const docs = await db.find<HistoryDoc>(
      QUALITY_HISTORY_COLLECTION,
      branch ? { branch } : {},
      {
        sort: { timestamp: -1 },
        limit,
      },
    );
    return {
      ...(branch ? { branch } : {}),
      entries: docs.map(toTrackBEntry),
    };
  } catch {
    return { ...(branch ? { branch } : {}), entries: [] };
  }
}

export function joinTrackBHistoryOntoTrends(
  trends: QualityTrendPoint[],
  historyEntries: TrackBHistoryEntry[],
  currentHead?: { commitSha?: string; debtRemaining: number; violationsTotal: number },
): QualityTrendPoint[] {
  const byFullSha = new Map<string, TrackBHistoryEntry>();
  const byShortSha = new Map<string, TrackBHistoryEntry>();

  for (const item of historyEntries) {
    byFullSha.set(item.commitSha, item);
    if (item.commitSha.length >= 7) {
      byShortSha.set(item.commitSha.slice(0, 7), item);
    }
  }

  return trends.map((point) => {
    const exact =
      byFullSha.get(point.commitSha) ??
      (point.commitSha.length >= 7 ? byShortSha.get(point.commitSha.slice(0, 7)) : undefined);

    if (exact) {
      return {
        ...point,
        debtRemaining: exact.debtRemaining,
        violationsTotal: exact.violationsTotal,
      };
    }

    if (
      currentHead?.commitSha &&
      (point.commitSha === currentHead.commitSha ||
        point.commitSha.slice(0, 7) === currentHead.commitSha.slice(0, 7))
    ) {
      return {
        ...point,
        debtRemaining: currentHead.debtRemaining,
        violationsTotal: currentHead.violationsTotal,
      };
    }

    return point;
  });
}
