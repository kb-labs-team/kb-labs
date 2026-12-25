import type {
  CiRepoSnapshot,
  FinopsAnomaly,
  FinopsConfig,
  RenewalsSummary,
} from '../contracts/index.js';

export interface EvaluateAnomaliesInput {
  config: FinopsConfig;
  renewals: RenewalsSummary;
  ciSnapshots: readonly CiRepoSnapshot[];
  now?: Date;
}

const SEVERITY_RANK = { critical: 0, warn: 1, info: 2 } as const;

export function evaluateAnomalies({
  config,
  renewals,
  ciSnapshots,
  now = new Date(),
}: EvaluateAnomaliesInput): FinopsAnomaly[] {
  const detectedAt = now.toISOString();
  const anomalies: FinopsAnomaly[] = [];

  for (const item of renewals.items) {
    if (!item.enabled) continue;
    if (item.status === 'overdue') {
      anomalies.push({
        entityId: `renewal:${item.id}`,
        kind: 'renewal_overdue',
        severity: 'critical',
        title: `Overdue payment: ${item.name}`,
        evidence: `Due ${item.nextDueDate} (${Math.abs(item.daysUntilDue)}d overdue), amount ${item.amount} ${item.currency}.`,
        nextTools: [`kb finops paid add --id ${item.id} --json`, 'kb finops due list --json'],
        detectedAt,
      });
    } else if (item.status === 'due_soon') {
      anomalies.push({
        entityId: `renewal:${item.id}`,
        kind: 'renewal_due_soon',
        severity: item.daysUntilDue <= 3 ? 'warn' : 'info',
        title: `Renewal due soon: ${item.name}`,
        evidence: `Due ${item.nextDueDate} (in ${item.daysUntilDue}d), amount ${item.amount} ${item.currency}${item.autoRenew ? ' (auto-renew)' : ' (manual)'}.`,
        nextTools: [`kb finops paid add --id ${item.id} --json`, 'kb finops due list --json'],
        detectedAt,
      });
    }
  }

  if (config.budget.monthlyLimit && config.budget.monthlyLimit > 0) {
    const pct = Math.round((renewals.monthlyBurn / config.budget.monthlyLimit) * 1000) / 10;
    if (pct >= config.budget.warnPct) {
      anomalies.push({
        entityId: 'budget:monthly',
        kind: 'budget_exceeded',
        severity: pct >= 100 ? 'critical' : 'warn',
        title: pct >= 100 ? 'Monthly budget exceeded' : 'Monthly budget nearing limit',
        evidence: `Monthly burn ${renewals.monthlyBurn} ${config.baseCurrency} is ${pct}% of ${config.budget.monthlyLimit} ${config.baseCurrency} limit.`,
        nextTools: ['kb finops due list --json', 'kb finops status --json'],
        detectedAt,
      });
    }
  }

  const repoCfgById = new Map(config.githubActions.map((r) => [r.id, r]));
  for (const snap of ciSnapshots) {
    if (snap.sourceStatus.status !== 'ok') {
      anomalies.push({
        entityId: `ci:${snap.repoId}`,
        kind: 'source_error',
        severity: snap.sourceStatus.status === 'missing_token' ? 'info' : 'warn',
        title: `GitHub Actions source unavailable: ${snap.label}`,
        evidence: snap.sourceStatus.message ?? `Status: ${snap.sourceStatus.status}`,
        nextTools: ['kb finops update --json', 'kb finops ci show --json'],
        detectedAt,
      });
      continue;
    }

    const thresholds = repoCfgById.get(snap.repoId)?.thresholds;
    if (!thresholds) continue;

    if (snap.dailyRunnerHours >= thresholds.dailyRunnerHoursWarn) {
      anomalies.push({
        entityId: `ci:${snap.repoId}:usage`,
        kind: 'ci_heavy_usage',
        severity: snap.dailyRunnerHours >= thresholds.dailyRunnerHoursWarn * 1.5 ? 'critical' : 'warn',
        title: `Heavy CI runner usage: ${snap.label}`,
        evidence: `${snap.dailyRunnerHours} billable runner-hrs/day over ${snap.windowDays}d (threshold ${thresholds.dailyRunnerHoursWarn} hrs/day).`,
        nextTools: ['kb finops ci show --json'],
        detectedAt,
      });
    }

    if (snap.totalBillableMinutes > 0 && snap.macosSharePct >= thresholds.macosShareWarnPct) {
      anomalies.push({
        entityId: `ci:${snap.repoId}:macos`,
        kind: 'ci_macos_share',
        severity: snap.macosSharePct >= Math.min(100, thresholds.macosShareWarnPct * 1.5) ? 'critical' : 'warn',
        title: `High macOS (10x) share: ${snap.label}`,
        evidence: `macOS consumes ${snap.macosSharePct}% of ${snap.totalBillableMinutes} billable minutes (threshold ${thresholds.macosShareWarnPct}%).`,
        nextTools: ['kb finops ci show --json'],
        detectedAt,
      });
    }

    if (snap.totalBillableMinutes > 0 && snap.wastedSharePct >= thresholds.wastedShareWarnPct) {
      anomalies.push({
        entityId: `ci:${snap.repoId}:waste`,
        kind: 'ci_wasted_minutes',
        severity: snap.wastedSharePct >= Math.min(100, thresholds.wastedShareWarnPct * 1.5) ? 'critical' : 'warn',
        title: `High wasted CI share: ${snap.label}`,
        evidence: `${snap.wastedBillableMinutes}/${snap.totalBillableMinutes} billable min (${snap.wastedSharePct}%) spent on failed, timed-out, or cancelled runs.`,
        nextTools: ['kb finops ci show --json'],
        detectedAt,
      });
    }

    for (const wf of snap.workflows) {
      if (wf.consecutiveScheduledFailures >= thresholds.redCronStreakWarn) {
        anomalies.push({
          entityId: `ci:${snap.repoId}:cron:${wf.workflow}`,
          kind: 'ci_red_cron',
          severity: 'warn',
          title: `Red scheduled workflow: ${wf.workflow}`,
          evidence: `${wf.consecutiveScheduledFailures} consecutive failed scheduled runs in ${snap.label} (${wf.wastedBillableMinutes} wasted billable min).`,
          nextTools: ['kb finops ci show --json'],
          detectedAt,
        });
      }
    }

    if (snap.cacheUsageBytes !== null && snap.cacheUsageBytes >= thresholds.cacheWarnBytes) {
      const cacheCapBytes = 10 * 1024 ** 3;
      const exceeded = snap.cacheUsageBytes >= cacheCapBytes;
      const gb = Math.round((snap.cacheUsageBytes / (1024 ** 3)) * 100) / 100;
      const limitGb = Math.round((thresholds.cacheWarnBytes / (1024 ** 3)) * 100) / 100;
      anomalies.push({
        entityId: `ci:${snap.repoId}:cache`,
        kind: 'ci_heavy_usage',
        severity: exceeded ? 'critical' : 'warn',
        title: exceeded
          ? `GitHub Actions cache exceeded 10 GB cap: ${snap.label}`
          : `GitHub Actions cache nearing 10 GB cap: ${snap.label}`,
        evidence: exceeded
          ? `Active Actions cache is ${gb} GiB (exceeds 10 GiB cap; warning threshold ${limitGb} GiB).`
          : `Active Actions cache is ${gb} GiB (warning threshold ${limitGb} GiB).`,
        nextTools: ['kb finops ci show --json'],
        detectedAt,
      });
    }
  }

  return anomalies.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.entityId.localeCompare(b.entityId));
}
