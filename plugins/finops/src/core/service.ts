import type { PluginContextV3 } from '@kb-labs/sdk';
import {
  FinopsError,
  type CiRepoSnapshot,
  type FinopsAnomaly,
  type FinopsAttentionPayload,
  type FinopsCiReport,
  type FinopsOverviewPayload,
  type FinopsStatusPayload,
  type FinopsSyncResult,
  type PaymentRecord,
  type RenewalsSummary,
} from '../contracts/index.js';
import { loadFinopsConfig } from './config-loader.js';
import {
  getFinopsDb,
  getLatestCiSnapshot,
  insertPaymentRecord,
  listPaymentRecords,
  pruneOldCiSnapshots,
  replaceAnomalies,
  saveCiSnapshot,
} from './db.js';
import { evaluateAnomalies } from './diagnostics.js';
import { collectGithubActionsSnapshot, type CollectGithubOptions } from './github-actions-collector.js';
import { advanceDueDate, evaluateRenewals } from './ledger.js';

const round2 = (v: number): number => Math.round(v * 100) / 100;

function computeOverall(anomalies: readonly FinopsAnomaly[]): 'ok' | 'warn' | 'critical' {
  if (anomalies.some((a) => a.severity === 'critical')) return 'critical';
  if (anomalies.some((a) => a.severity === 'warn')) return 'warn';
  return 'ok';
}

function buildCiReport(snapshots: readonly CiRepoSnapshot[]): FinopsCiReport {
  const totalBillableMinutes = snapshots.reduce((sum, s) => sum + s.totalBillableMinutes, 0);
  const totalWastedBillableMinutes = snapshots.reduce((sum, s) => sum + s.wastedBillableMinutes, 0);
  const macosBillable = snapshots.reduce((sum, s) => sum + s.byOs.macos.billableMinutes, 0);
  const dailyRunnerHours = round2(snapshots.reduce((sum, s) => sum + s.dailyRunnerHours, 0));
  const caches = snapshots.map((s) => s.cacheUsageBytes).filter((b): b is number => typeof b === 'number');
  return {
    totalBillableMinutes,
    totalWastedBillableMinutes,
    wastedSharePct: totalBillableMinutes > 0 ? round2((totalWastedBillableMinutes / totalBillableMinutes) * 100) : 0,
    macosSharePct: totalBillableMinutes > 0 ? round2((macosBillable / totalBillableMinutes) * 100) : 0,
    dailyRunnerHours,
    cacheUsageBytes: caches.length > 0 ? caches.reduce((a, b) => a + b, 0) : null,
    repos: [...snapshots],
  };
}

export async function getOverview(now = new Date()): Promise<FinopsOverviewPayload> {
  const config = await loadFinopsConfig();
  const docs = await getFinopsDb();
  const payments = await listPaymentRecords(docs, 200);
  const renewals = evaluateRenewals(config, payments, now);

  const snapshots: CiRepoSnapshot[] = [];
  for (const repoCfg of config.githubActions) {
    const latest = await getLatestCiSnapshot(docs, repoCfg.id);
    if (latest) snapshots.push(latest);
  }
  const ci = buildCiReport(snapshots);
  const anomalies = evaluateAnomalies({ config, renewals, ciSnapshots: snapshots, now });
  const budgetLimit = config.budget.monthlyLimit ?? null;
  const budgetPct = budgetLimit && budgetLimit > 0 ? round2((renewals.monthlyBurn / budgetLimit) * 100) : null;

  return {
    overall: computeOverall(anomalies),
    checkedAt: now.toISOString(),
    baseCurrency: config.baseCurrency,
    budgetLimit,
    budgetPct,
    renewals,
    ci,
    anomalies,
  };
}

export async function getStatus(now = new Date()): Promise<FinopsStatusPayload> {
  const overview = await getOverview(now);
  return {
    overall: overview.overall,
    checkedAt: overview.checkedAt,
    baseCurrency: overview.baseCurrency,
    monthlyBurn: overview.renewals.monthlyBurn,
    dueNext14d: overview.renewals.dueNext14d,
    overdueCount: overview.renewals.overdueCount,
    dueSoonCount: overview.renewals.dueSoonCount,
    ciBillableMinutes: overview.ci.totalBillableMinutes,
    ciWastedSharePct: overview.ci.wastedSharePct,
    ciMacosSharePct: overview.ci.macosSharePct,
    ciDailyRunnerHours: overview.ci.dailyRunnerHours,
    anomalyCount: overview.anomalies.length,
    anomalies: overview.anomalies,
  };
}

export async function listRenewals(now = new Date()): Promise<RenewalsSummary> {
  const config = await loadFinopsConfig();
  const docs = await getFinopsDb();
  const payments = await listPaymentRecords(docs, 200);
  return evaluateRenewals(config, payments, now);
}

export interface MarkPaidInput {
  itemId: string;
  amount?: number;
  note?: string;
  paidAt?: string;
}

export async function markItemPaid(input: MarkPaidInput, now = new Date()): Promise<{ record: PaymentRecord; renewals: RenewalsSummary }> {
  const config = await loadFinopsConfig();
  const item = config.items.find((entry) => entry.id === input.itemId);
  if (!item) {
    throw new FinopsError(
      'FINOPS_ITEM_NOT_FOUND',
      `No configured FinOps renewal item found with id "${input.itemId}".`,
      'Run "kb finops due list --json" to list configured item IDs.',
      { itemId: input.itemId },
    );
  }
  const docs = await getFinopsDb();
  const existingPayments = await listPaymentRecords(docs, 200);
  const currentSummary = evaluateRenewals(config, existingPayments, now);
  const currentView = currentSummary.items.find((entry) => entry.id === item.id)!;
  const previousDueDate = currentView.nextDueDate;
  const nextDueDate = advanceDueDate(previousDueDate, item.cycle);

  const saved = await insertPaymentRecord(docs, {
    itemId: item.id,
    paidAt: input.paidAt ?? now.toISOString(),
    amount: input.amount ?? item.amount,
    currency: item.currency,
    previousDueDate,
    nextDueDate,
    ...(input.note ? { note: input.note } : {}),
  });

  const updatedPayments = [saved, ...existingPayments];
  const renewals = evaluateRenewals(config, updatedPayments, now);
  return { record: saved, renewals };
}

export async function getCiReport(): Promise<FinopsCiReport> {
  const config = await loadFinopsConfig();
  const docs = await getFinopsDb();
  const snapshots: CiRepoSnapshot[] = [];
  for (const repoCfg of config.githubActions) {
    const latest = await getLatestCiSnapshot(docs, repoCfg.id);
    if (latest) snapshots.push(latest);
  }
  return buildCiReport(snapshots);
}

export async function listAnomalies(now = new Date()): Promise<{ anomalies: FinopsAnomaly[]; overall: 'ok' | 'warn' | 'critical' }> {
  const overview = await getOverview(now);
  return { anomalies: overview.anomalies, overall: overview.overall };
}

export async function getAttentionSummary(now = new Date()): Promise<FinopsAttentionPayload> {
  const { anomalies } = await listAnomalies(now);
  const actionable = anomalies.filter((a) => a.severity === 'critical' || a.severity === 'warn');
  if (actionable.length === 0) {
    return { label: null, severity: null, count: 0 };
  }
  const hasCritical = actionable.some((a) => a.severity === 'critical');
  return {
    label: `${actionable.length}`,
    severity: hasCritical ? 'critical' : 'warn',
    count: actionable.length,
  };
}

export async function syncNow(
  _ctx?: PluginContextV3,
  opts: CollectGithubOptions = {},
): Promise<FinopsSyncResult> {
  const now = opts.now ?? new Date();
  const config = await loadFinopsConfig();
  const docs = await getFinopsDb();

  const snapshots: CiRepoSnapshot[] = [];
  for (const repoCfg of config.githubActions) {
    const snap = await collectGithubActionsSnapshot(repoCfg, { ...opts, now });
    await saveCiSnapshot(docs, snap);
    snapshots.push(snap);
  }

  await pruneOldCiSnapshots(docs, config.schedule.retentionDays, now);
  const payments = await listPaymentRecords(docs, 200);
  const renewals = evaluateRenewals(config, payments, now);
  const anomalies = evaluateAnomalies({ config, renewals, ciSnapshots: snapshots, now });
  await replaceAnomalies(docs, anomalies);

  return {
    syncedAt: now.toISOString(),
    reposCollected: snapshots.length,
    anomalies,
    repos: snapshots.map((s) => ({
      repoId: s.repoId,
      repo: s.repo,
      status: s.sourceStatus.status,
      billableMinutes: s.totalBillableMinutes,
      wastedBillableMinutes: s.wastedBillableMinutes,
    })),
  };
}
