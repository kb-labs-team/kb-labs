import type { BaseDocument } from '@kb-labs/sdk';
import type { BillingCycle, CurrencyCode, ItemCategory } from './config.js';

export const COLLECTIONS = {
  paymentRecords: 'finops_payment_records',
  ciSnapshots: 'finops_ci_snapshots',
  anomalies: 'finops_anomalies',
} as const;

export type RenewalStatus = 'overdue' | 'due_soon' | 'upcoming' | 'disabled';

export interface PaymentRecord {
  id?: string;
  itemId: string;
  paidAt: string;
  amount: number;
  currency: CurrencyCode;
  previousDueDate: string;
  nextDueDate: string;
  note?: string;
}

export type PaymentRecordDoc = BaseDocument & Omit<PaymentRecord, 'id'>;

export interface RenewalItemView {
  id: string;
  name: string;
  provider?: string;
  category: ItemCategory;
  amount: number;
  currency: CurrencyCode;
  /** Amount converted into baseCurrency. */
  baseAmount: number;
  /** Normalized monthly cost in baseCurrency. */
  monthlyBaseAmount: number;
  cycle: BillingCycle;
  nextDueDate: string;
  daysUntilDue: number;
  status: RenewalStatus;
  autoRenew: boolean;
  billingUrl?: string;
  paymentHint?: string;
  notes?: string;
  enabled: boolean;
  lastPaidAt?: string;
}

export interface RenewalsSummary {
  baseCurrency: CurrencyCode;
  monthlyBurn: number;
  yearlyBurn: number;
  dueNext14d: number;
  dueNext30d: number;
  overdueCount: number;
  dueSoonCount: number;
  items: RenewalItemView[];
  recentPayments: PaymentRecord[];
}

export interface SourceStatus {
  status: 'ok' | 'missing_token' | 'error';
  message?: string;
  checkedAt: string;
}

export interface CiOsBucket {
  jobs: number;
  wallMinutes: number;
  billableMinutes: number;
  wastedBillableMinutes: number;
  multiplier: number;
}

export interface CiOsBreakdown {
  linux: CiOsBucket;
  windows: CiOsBucket;
  macos: CiOsBucket;
}

export interface CiWorkflowSummary {
  workflow: string;
  name: string;
  runs: number;
  successRuns: number;
  failedRuns: number;
  cancelledRuns: number;
  wallMinutes: number;
  billableMinutes: number;
  wastedBillableMinutes: number;
  macosSharePct: number;
  consecutiveScheduledFailures: number;
}

export interface CiJobSummary {
  workflow: string;
  name: string;
  os: 'linux' | 'windows' | 'macos';
  runs: number;
  failedRuns: number;
  avgDurationMin: number;
  billableMinutes: number;
  wastedBillableMinutes: number;
}

export interface CiRepoSnapshot {
  id?: string;
  repoId: string;
  label: string;
  repo: string;
  windowDays: number;
  collectedAt: string;
  sourceStatus: SourceStatus;
  runsAnalyzed: number;
  jobsAnalyzed: number;
  totalWallMinutes: number;
  totalBillableMinutes: number;
  wastedWallMinutes: number;
  wastedBillableMinutes: number;
  wastedSharePct: number;
  macosSharePct: number;
  dailyRunnerHours: number;
  cacheUsageBytes: number | null;
  byOs: CiOsBreakdown;
  workflows: CiWorkflowSummary[];
  topJobs: CiJobSummary[];
}

export type CiRepoSnapshotDoc = BaseDocument & Omit<CiRepoSnapshot, 'id'>;

export type AnomalySeverity = 'info' | 'warn' | 'critical';

export type AnomalyKind =
  | 'renewal_overdue'
  | 'renewal_due_soon'
  | 'budget_exceeded'
  | 'ci_heavy_usage'
  | 'ci_macos_share'
  | 'ci_wasted_minutes'
  | 'ci_red_cron'
  | 'source_error';

export interface FinopsAnomaly {
  id?: string;
  entityId: string;
  kind: AnomalyKind;
  severity: AnomalySeverity;
  title: string;
  evidence: string;
  nextTools: string[];
  detectedAt: string;
}

export type FinopsAnomalyDoc = BaseDocument & Omit<FinopsAnomaly, 'id'>;

export interface FinopsCiReport {
  totalBillableMinutes: number;
  totalWastedBillableMinutes: number;
  wastedSharePct: number;
  macosSharePct: number;
  dailyRunnerHours: number;
  cacheUsageBytes: number | null;
  repos: CiRepoSnapshot[];
}

export interface FinopsOverviewPayload {
  overall: 'ok' | 'warn' | 'critical';
  checkedAt: string;
  baseCurrency: CurrencyCode;
  budgetLimit: number | null;
  budgetPct: number | null;
  renewals: RenewalsSummary;
  ci: FinopsCiReport;
  anomalies: FinopsAnomaly[];
}

export interface FinopsStatusPayload {
  overall: 'ok' | 'warn' | 'critical';
  checkedAt: string;
  baseCurrency: CurrencyCode;
  monthlyBurn: number;
  dueNext14d: number;
  overdueCount: number;
  dueSoonCount: number;
  ciBillableMinutes: number;
  ciWastedSharePct: number;
  ciMacosSharePct: number;
  ciDailyRunnerHours: number;
  anomalyCount: number;
  anomalies: FinopsAnomaly[];
}

export interface FinopsAttentionPayload {
  label: string | null;
  severity: AnomalySeverity | null;
  count: number;
}

export interface FinopsSyncResult {
  syncedAt: string;
  reposCollected: number;
  anomalies: FinopsAnomaly[];
  repos: Array<{
    repoId: string;
    repo: string;
    status: SourceStatus['status'];
    billableMinutes: number;
    wastedBillableMinutes: number;
  }>;
}
