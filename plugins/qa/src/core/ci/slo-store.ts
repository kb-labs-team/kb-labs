import type {
  BaseDocument,
  IDocumentDatabase,
  PluginContextV3,
} from '@kb-labs/sdk';
import {
  CI_SLO_BREACH_ALERT_THRESHOLD,
  CI_SLO_SCHEMA_VERSION,
  QA_COLLECTIONS,
  parseCiSloSnapshot,
  type CiSloIngestResult,
  type CiSloMetric,
  type CiSloSnapshot,
  type CiSloSnapshotSummary,
} from '../../contracts/index.js';
import { sha256Hex } from '../config/resolve-config.js';
import { QAProductError, resolveScopeContext } from '../proposals/proposal-store.js';

interface CiSloSnapshotDoc extends BaseDocument {
  tenantId: string;
  projectId: string;
  repo: string;
  schemaVersion: typeof CI_SLO_SCHEMA_VERSION;
  generatedAt: string;
  windowDays: number;
  overallStatus: CiSloSnapshot['overallStatus'];
  metrics: CiSloMetric[];
  cacheUsage?: CiSloSnapshot['cacheUsage'];
  consecutiveBreaches: Record<string, number>;
  alertMetricIds: string[];
  activityId?: string;
  activityVersion?: number;
}

type CiSloContext = Pick<PluginContextV3, 'projectId' | 'tenantId' | 'cwd' | 'caller' | 'platform'>;

const ensuredSloDatabases = new WeakSet<object>();

function requireSloDatabase(db: IDocumentDatabase | undefined): IDocumentDatabase {
  if (!db) {
    throw new QAProductError({
      code: 'KB_ADAPTER_NOT_CONFIGURED',
      statusCode: 503,
      message: 'Platform documentDatabase adapter is required for CI SLO snapshots.',
      hint: 'Configure platform.adapters.documentDatabase in kb.config.jsonc.',
    });
  }
  return db;
}

async function ensureSloCollection(db: IDocumentDatabase): Promise<void> {
  if (ensuredSloDatabases.has(db)) {
    return;
  }
  const maybeEnsure = (db as { ensureCollection?: (name: string) => Promise<void> }).ensureCollection;
  if (typeof maybeEnsure === 'function') {
    await maybeEnsure.call(db, QA_COLLECTIONS.CI_SLO);
  }
  ensuredSloDatabases.add(db);
}

function buildDocId(tenantId: string, projectId: string, repo: string, generatedAt: string): string {
  return `ci_slo_${sha256Hex(`${tenantId}:${projectId}:${repo}:${generatedAt}`).slice(0, 24)}`;
}

export function buildCiSloSummary(doc: CiSloSnapshotDoc): CiSloSnapshotSummary {
  const metrics = doc.metrics.map((metric) => ({
    ...metric,
    consecutiveBreaches: doc.consecutiveBreaches[metric.id] ?? metric.consecutiveBreaches ?? 0,
  }));
  const breachCount = metrics.filter((m) => m.status === 'BREACH').length;
  const warnCount = metrics.filter((m) => m.status === 'WARN').length;
  return {
    schemaVersion: CI_SLO_SCHEMA_VERSION,
    generatedAt: doc.generatedAt,
    repo: doc.repo,
    windowDays: doc.windowDays,
    overallStatus: doc.overallStatus,
    breachCount,
    warnCount,
    consecutiveBreachAlerts: [...doc.alertMetricIds],
    metrics,
    ...(doc.cacheUsage ? { cacheUsage: doc.cacheUsage } : {}),
  };
}

function sanitizeActivityEntityId(repo: string): string {
  const sanitized = repo.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  return sanitized || 'ci_slo';
}

async function syncBreachAttentionActivity(
  ctx: CiSloContext,
  repo: string,
  generatedAt: string,
  alertMetricIds: string[],
  metrics: CiSloMetric[],
  previousActivity?: { id: string; version: number },
): Promise<{ id: string; version: number } | undefined> {
  const activity = ctx.platform?.activity;
  if (!activity) {
    return undefined;
  }
  const safeId = sanitizeActivityEntityId(repo);
  try {
    // Recovery: resolve/close any previously open breach activity.
    if (alertMetricIds.length === 0) {
      if (previousActivity && typeof activity.update === 'function') {
        await activity.update({
          id: previousActivity.id,
          expectedVersion: previousActivity.version,
          requestKey: `qa-ci-slo:${safeId}:${generatedAt}:resolved`,
          patch: {
            status: 'completed',
            summary: `CI SLO breach resolved for ${repo}.`,
          },
        });
      }
      return undefined;
    }

    const labels = alertMetricIds
      .map((id) => metrics.find((m) => m.id === id)?.label ?? id)
      .slice(0, 5);
    const summary = `CI SLO breach (${alertMetricIds.length} metric${alertMetricIds.length === 1 ? '' : 's'} >= ${CI_SLO_BREACH_ALERT_THRESHOLD} consecutive snapshots): ${labels.join(', ')}`;

    // Avoid spamming duplicate waiting entries when a breach activity is already open.
    if (previousActivity && typeof activity.update === 'function') {
      const updated = await activity.update({
        id: previousActivity.id,
        expectedVersion: previousActivity.version,
        requestKey: `qa-ci-slo:${safeId}:${generatedAt}:waiting`,
        patch: {
          status: 'waiting',
          summary: summary.slice(0, 240),
        },
      });
      return { id: previousActivity.id, version: updated?.version ?? previousActivity.version + 1 };
    }

    if (typeof activity.create !== 'function') {
      return undefined;
    }
    const created = await activity.create({
      title: `CI SLO breach · ${repo}`,
      requestKey: `qa-ci-slo:${safeId}:${generatedAt}:create`,
      references: [
        {
          label: 'Open QA Overview',
          entityRef: { kind: 'qa-ci-slo', id: safeId },
        },
      ],
    });
    let version = created.version;
    if (typeof activity.update === 'function') {
      const updated = await activity.update({
        id: created.id,
        expectedVersion: created.version,
        requestKey: `qa-ci-slo:${safeId}:${generatedAt}:waiting`,
        patch: {
          status: 'waiting',
          summary: summary.slice(0, 240),
        },
      });
      version = updated?.version ?? created.version + 1;
    }
    return { id: created.id, version };
  } catch (error) {
    ctx.platform?.logger?.warn?.('Failed to sync CI SLO breach activity entry', {
      repo,
      generatedAt,
      error: error instanceof Error ? error.message : String(error),
    });
    return previousActivity;
  }
}

export async function ingestCiSloSnapshot(
  ctx: CiSloContext,
  rawSnapshot: unknown,
): Promise<CiSloIngestResult> {
  const snapshot = parseCiSloSnapshot(rawSnapshot);
  const db = requireSloDatabase(ctx.platform?.documentDatabase);
  await ensureSloCollection(db);

  const { tenantId, projectId } = resolveScopeContext(ctx);
  const docId = buildDocId(tenantId, projectId, snapshot.repo, snapshot.generatedAt);

  const existing = await db.find<CiSloSnapshotDoc>(
    QA_COLLECTIONS.CI_SLO,
    { tenantId, projectId, repo: snapshot.repo, generatedAt: snapshot.generatedAt },
    { limit: 1 },
  );
  if (existing[0]) {
    const doc = existing[0];
    return {
      id: doc.id,
      repo: doc.repo,
      generatedAt: doc.generatedAt,
      overallStatus: doc.overallStatus,
      metricsCount: doc.metrics.length,
      breachCount: doc.metrics.filter((m) => m.status === 'BREACH').length,
      consecutiveBreachAlerts: [...doc.alertMetricIds],
      duplicate: true,
      ...(doc.activityId ? { activityId: doc.activityId } : {}),
    };
  }

  // Filter strictly older snapshots in memory so out-of-order backfills never stack onto newer streaks.
  const allRepoDocs = await db.find<CiSloSnapshotDoc>(
    QA_COLLECTIONS.CI_SLO,
    { tenantId, projectId, repo: snapshot.repo },
    { sort: { generatedAt: -1 }, limit: 100 },
  );
  const previousDoc = allRepoDocs.find((d) => d.generatedAt < snapshot.generatedAt);
  const isLatest = !allRepoDocs.some((d) => d.generatedAt > snapshot.generatedAt);
  const prevCounts = previousDoc?.consecutiveBreaches ?? {};

  const consecutiveBreaches: Record<string, number> = {};
  const alertMetricIds: string[] = [];
  const enrichedMetrics: CiSloMetric[] = snapshot.metrics.map((metric) => {
    const count = metric.status === 'BREACH' ? (prevCounts[metric.id] ?? 0) + 1 : 0;
    consecutiveBreaches[metric.id] = count;
    if (count >= CI_SLO_BREACH_ALERT_THRESHOLD) {
      alertMetricIds.push(metric.id);
    }
    return {
      ...metric,
      consecutiveBreaches: count,
    };
  });

  // Persist snapshot BEFORE emitting Activity so DB write failures never leave orphan attention entries.
  const nowMs = Date.now();
  const doc: CiSloSnapshotDoc = {
    id: docId,
    createdAt: nowMs,
    updatedAt: nowMs,
    tenantId,
    projectId,
    repo: snapshot.repo,
    schemaVersion: CI_SLO_SCHEMA_VERSION,
    generatedAt: snapshot.generatedAt,
    windowDays: snapshot.windowDays,
    overallStatus: snapshot.overallStatus,
    metrics: enrichedMetrics,
    ...(snapshot.cacheUsage ? { cacheUsage: snapshot.cacheUsage } : {}),
    consecutiveBreaches,
    alertMetricIds,
  };

  const inserted = await db.insertOne<CiSloSnapshotDoc>(QA_COLLECTIONS.CI_SLO, doc);
  const persistedId = inserted?.id ?? doc.id;

  let activityId: string | undefined;
  if (isLatest) {
    const previousActivity =
      previousDoc?.activityId && typeof previousDoc.activityVersion === 'number'
        ? { id: previousDoc.activityId, version: previousDoc.activityVersion }
        : undefined;
    const syncedActivity = await syncBreachAttentionActivity(
      ctx,
      snapshot.repo,
      snapshot.generatedAt,
      alertMetricIds,
      enrichedMetrics,
      previousActivity,
    );
    if (syncedActivity && typeof db.updateById === 'function') {
      activityId = syncedActivity.id;
      doc.activityId = syncedActivity.id;
      doc.activityVersion = syncedActivity.version;
      await db.updateById<CiSloSnapshotDoc>(QA_COLLECTIONS.CI_SLO, persistedId, {
        $set: {
          activityId: syncedActivity.id,
          activityVersion: syncedActivity.version,
          updatedAt: Date.now(),
        },
      });
    }
  }

  return {
    id: persistedId,
    repo: doc.repo,
    generatedAt: doc.generatedAt,
    overallStatus: doc.overallStatus,
    metricsCount: enrichedMetrics.length,
    breachCount: enrichedMetrics.filter((m) => m.status === 'BREACH').length,
    consecutiveBreachAlerts: alertMetricIds,
    duplicate: false,
    ...(activityId ? { activityId } : {}),
  };
}

export async function getLatestCiSloSummary(
  ctx: CiSloContext,
  repo?: string,
): Promise<CiSloSnapshotSummary | null> {
  const db = ctx.platform?.documentDatabase;
  if (!db) {
    return null;
  }
  await ensureSloCollection(db);
  const { tenantId, projectId } = resolveScopeContext(ctx);
  const filter: Record<string, unknown> = { tenantId, projectId };
  if (repo) {
    filter.repo = repo;
  }
  const docs = await db.find<CiSloSnapshotDoc>(
    QA_COLLECTIONS.CI_SLO,
    filter,
    { sort: { generatedAt: -1 }, limit: 1 },
  );
  if (!docs[0]) {
    return null;
  }
  return buildCiSloSummary(docs[0]);
}
