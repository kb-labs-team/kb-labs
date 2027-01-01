/**
 * @module @kb-labs/studio-app/modules/admin/quotas-api
 *
 * Typed API client and BigInt-safe human unit helpers for ADR-0075 (Rev 10)
 * hierarchical adapter quotas, presets, backtesting, boost workflows, and
 * storage cleanup.
 */

import { authClient } from '@/auth/shared-client';

export type QuotaScopeType =
  | 'installation'
  | 'tenant'
  | 'project_default'
  | 'project'
  | 'user_default'
  | 'user'
  | 'automation'
  | 'app';

export type QuotaMode = 'hard' | 'warn';

export type QuotaWindow =
  | 'minute'
  | 'hour'
  | 'day'
  | 'calendar_month'
  | 'per_call'
  | 'per_execution'
  | 'gauge';

export type QuotaResource =
  | 'llm'
  | 'embeddings'
  | 'vectorStore'
  | 'storage'
  | 'runtime.fs'
  | 'documentDatabase'
  | 'kvStore'
  | 'notifier'
  | 'eventBus'
  | 'cache';

export type QuotaMetric =
  | 'ai.cost_nano_usd'
  | 'llm.tokens'
  | 'llm.rpm'
  | 'llm.max_tokens_per_request'
  | 'embeddings.tokens'
  | 'embeddings.rpm'
  | 'embeddings.max_batch_items'
  | 'vectorStore.stored_vectors'
  | 'vectorStore.write_ops'
  | 'vectorStore.write_ops_per_min'
  | 'vectorStore.max_upsert_batch'
  | 'storage.stored_bytes'
  | 'storage.write_bytes'
  | 'storage.max_object_bytes'
  | 'fs.run_write_bytes'
  | 'fs.max_single_write_bytes'
  | 'documentDatabase.stored_bytes'
  | 'documentDatabase.write_ops'
  | 'documentDatabase.write_ops_per_min'
  | 'documentDatabase.max_doc_bytes'
  | 'kvStore.stored_bytes'
  | 'kvStore.write_ops'
  | 'kvStore.write_ops_per_min'
  | 'kvStore.max_value_bytes'
  | 'notifier.deliveries'
  | 'eventBus.publishes_per_min'
  | 'eventBus.max_payload_bytes'
  | 'cache.max_value_bytes';

export type QuotaUnpricedModelPolicy = 'deny' | 'configured_max_rate';
export type ParentQuotaHealth = 'healthy' | 'approaching' | 'exhausted';
export type QuotaPresetId = 'monitor-only' | 'balanced-team' | 'strict-sandbox';
export type QuotaCategoryKey = 'ai' | 'data' | 'workspace';

export interface QuotaBoostGrant {
  deltaCanonical: string;
  grantedBy: string;
  grantedAtMs: number;
  expiresAtMs?: number;
  reason?: string;
}

export interface QuotaPolicyDto {
  policyId: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  limitCanonical: string;
  thresholdsPct: number[];
  boost?: QuotaBoostGrant;
  unpricedModelPolicy: QuotaUnpricedModelPolicy;
  maxFallbackRatePer1MUsd?: string;
  revision: number;
  archivedAtMs?: number;
}

export interface QuotaBalanceViewDto {
  policyId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  windowBucketKey: string;
  resetGeneration: number;
  mode: QuotaMode;
  effectiveLimitNano: string;
  settledNano: string;
  heldNano: string;
  availableNano: string;
  providerMismatchDebtNano: string;
  policyOverageNano: string;
  unpricedCalls: number;
  percentUsed: number;
  health: ParentQuotaHealth;
  resetsAt: string;
}

export interface QuotaIncidentDto {
  incidentId: string;
  kind: string;
  severity: 'warning' | 'critical';
  scopeKey: string;
  summary: string;
  resolved: boolean;
  occurredAtMs: number;
}

export interface QuotaPresetPolicySpecDto {
  scopeType: Extract<QuotaScopeType, 'tenant' | 'project_default' | 'user_default'>;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  limitCanonical: string;
  thresholdsPct: number[];
  unpricedModelPolicy: QuotaUnpricedModelPolicy;
}

export interface QuotaPresetDto {
  presetId: QuotaPresetId;
  label: string;
  description: string;
  policies: QuotaPresetPolicySpecDto[];
}

export interface QuotaObservedWindowDto {
  receiptCount: number;
  aiCostNanoUsd: string;
  unpricedCalls: number;
  mismatchCount: number;
}

export interface QuotaEffectiveBottleneckDto {
  policyId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
  metric: QuotaMetric;
  mode: QuotaMode;
  availableNano: string;
  percentUsed: number;
  health: ParentQuotaHealth;
  resetsAt: string;
  explanation: string;
}

export interface AdminQuotasResponseDto {
  policies: QuotaPolicyDto[];
  balances: QuotaBalanceViewDto[];
  recentReceipts: Array<Record<string, unknown>>;
  incidents: QuotaIncidentDto[];
  policyRevision: number;
  volatileKvWarning: boolean;
  presets: QuotaPresetDto[];
  observedSummary: {
    last24h: QuotaObservedWindowDto;
    last30d: QuotaObservedWindowDto;
  };
  effectiveBottleneck: QuotaEffectiveBottleneckDto | null;
  canManageInstallation: boolean;
  multiTenant?: boolean;
  entityLabels?: Record<string, string>;
}

export interface QuotaPresetDiffEntryDto {
  action: 'create' | 'update' | 'unchanged';
  scopeKey: string;
  before: {
    policyId: string;
    mode: QuotaMode;
    window: QuotaWindow;
    limitCanonical: string;
  } | null;
  after: QuotaPresetPolicySpecDto;
}

export interface QuotaPresetPreviewResponseDto {
  preset: QuotaPresetDto;
  diff: QuotaPresetDiffEntryDto[];
}

export interface QuotaPresetApplyResponseDto {
  policyRevision?: number;
  appliedPolicies?: QuotaPolicyDto[];
  [key: string]: unknown;
}

export interface QuotaUndoResponseDto {
  policyRevision?: number;
  restoredPolicies?: QuotaPolicyDto[];
  [key: string]: unknown;
}

export interface QuotaBacktestResponseDto {
  metric: QuotaMetric;
  window: QuotaWindow;
  limitCanonical: string;
  hasHistory: boolean;
  observationCount: number;
  firstObservationDate: string | null;
  lastObservationDate: string | null;
  windowBuckets: number;
  peak: string | null;
  average: string | null;
  daysExceedingLimit: number;
  windowsExceedingLimit: number;
  pricedCount: number;
  unpricedCount: number;
  pricedCoveragePct: number | null;
  note: string;
}

export interface QuotaReconcileResponseDto {
  expiredUnstarted: string[];
  movedToPendingReconciliation: string[];
  finalizedConservativeCeiling: string[];
}

export interface QuotaBoostRequestDto {
  requestId: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  policyId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  requestedDeltaCanonical: string;
  reason: string;
  requestedBy: string;
  status: 'pending' | 'approved' | 'declined' | 'expired' | 'superseded';
  revision: number;
  resolvedBy?: string;
  resolvedAtMs?: number;
  expiresAtMs?: number;
}

export interface ProjectQuotasResponseDto {
  projectId: string;
  ceiling: QuotaPolicyDto[];
  subLimits: QuotaPolicyDto[];
  balances: QuotaBalanceViewDto[];
  pendingBoostRequests: QuotaBoostRequestDto[];
  boostRequests: QuotaBoostRequestDto[];
  volatileKvWarning: boolean;
  entityLabels?: Record<string, string>;
}

export interface StorageBreakdownPrefixDto {
  prefix: string;
  objectCount: number;
  bytes: string;
}

export interface StorageBreakdownResponseDto {
  projectId: string;
  prefixes: StorageBreakdownPrefixDto[];
  totalBytes: string;
  canDeletePrefixes: boolean;
  providerConfigured: boolean;
}

export interface StorageDeleteResponseDto {
  projectId: string;
  deletedPrefixes: string[];
  reclaimedBytes: string;
  providerConfigured: boolean;
}

export interface AccountQuotaItemDto {
  scopeType: QuotaScopeType;
  scopeId: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  effectiveLimit: string;
  settled: string;
  held: string;
  available: string;
  providerMismatchDebt: string;
  policyOverage: string;
  percentUsed: number;
  resetsAt: string;
}

export interface AccountQuotasResponseDto {
  items: AccountQuotaItemDto[];
  parentHealth: ParentQuotaHealth;
  volatileKvWarning?: boolean;
  evaluatedAtMs: number;
}

export interface AppQuotaSummaryItemDto {
  policyId: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  effectiveLimit: string;
  settled: string;
  held: string;
  available: string;
  percentUsed: number;
  resetsAt: string;
}

export interface AppQuotaSummaryDto {
  caps: AppQuotaSummaryItemDto[];
  parentHealth: ParentQuotaHealth;
}

export interface QuotaPolicyMutationPayload {
  scopeType: QuotaScopeType;
  scopeId?: string;
  projectId?: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  limitCanonical?: string;
  limitUsd?: string;
  thresholdsPct?: number[];
  unpricedModelPolicy?: QuotaUnpricedModelPolicy;
  maxFallbackRatePer1MUsd?: string;
}

export interface InitialQuotaEntryPayload {
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  limitCanonical?: string;
  limitUsd?: string;
  thresholdsPct?: number[];
  unpricedModelPolicy?: QuotaUnpricedModelPolicy;
}

// ── Metric metadata (human labels, categories, default units) ────────────────

export interface QuotaMetricMeta {
  metric: QuotaMetric;
  resource: QuotaResource;
  category: QuotaCategoryKey;
  unitKind: 'usd' | 'bytes' | 'vectors' | 'tokens' | 'count' | 'rpm';
  defaultWindow: QuotaWindow;
  labelKey: string;
  fallbackLabel: string;
}

export const QUOTA_METRICS_META: readonly QuotaMetricMeta[] = [
  { metric: 'ai.cost_nano_usd', resource: 'llm', category: 'ai', unitKind: 'usd', defaultWindow: 'calendar_month', labelKey: 'admin.quotas.metrics.aiSpend', fallbackLabel: 'AI Spend' },
  { metric: 'llm.tokens', resource: 'llm', category: 'ai', unitKind: 'tokens', defaultWindow: 'calendar_month', labelKey: 'admin.quotas.metrics.llmTokens', fallbackLabel: 'LLM Tokens' },
  { metric: 'llm.rpm', resource: 'llm', category: 'ai', unitKind: 'rpm', defaultWindow: 'minute', labelKey: 'admin.quotas.metrics.llmRpm', fallbackLabel: 'LLM Request Rate' },
  { metric: 'llm.max_tokens_per_request', resource: 'llm', category: 'ai', unitKind: 'tokens', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.llmMaxTokensPerReq', fallbackLabel: 'Max Tokens per Request' },
  { metric: 'embeddings.tokens', resource: 'embeddings', category: 'ai', unitKind: 'tokens', defaultWindow: 'calendar_month', labelKey: 'admin.quotas.metrics.embeddingsTokens', fallbackLabel: 'Embedding Tokens' },
  { metric: 'embeddings.rpm', resource: 'embeddings', category: 'ai', unitKind: 'rpm', defaultWindow: 'minute', labelKey: 'admin.quotas.metrics.embeddingsRpm', fallbackLabel: 'Embeddings Request Rate' },
  { metric: 'embeddings.max_batch_items', resource: 'embeddings', category: 'ai', unitKind: 'count', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.embeddingsMaxBatch', fallbackLabel: 'Max Embedding Batch Size' },

  { metric: 'vectorStore.stored_vectors', resource: 'vectorStore', category: 'data', unitKind: 'vectors', defaultWindow: 'gauge', labelKey: 'admin.quotas.metrics.vectorStorage', fallbackLabel: 'Vector Storage' },
  { metric: 'vectorStore.write_ops', resource: 'vectorStore', category: 'data', unitKind: 'count', defaultWindow: 'day', labelKey: 'admin.quotas.metrics.vectorWrites', fallbackLabel: 'Vector Write Operations' },
  { metric: 'vectorStore.write_ops_per_min', resource: 'vectorStore', category: 'data', unitKind: 'rpm', defaultWindow: 'minute', labelKey: 'admin.quotas.metrics.vectorWritesRpm', fallbackLabel: 'Vector Writes per Minute' },
  { metric: 'vectorStore.max_upsert_batch', resource: 'vectorStore', category: 'data', unitKind: 'count', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.vectorMaxBatch', fallbackLabel: 'Max Vector Upsert Batch' },
  { metric: 'storage.stored_bytes', resource: 'storage', category: 'data', unitKind: 'bytes', defaultWindow: 'gauge', labelKey: 'admin.quotas.metrics.objectStorage', fallbackLabel: 'Object Storage' },
  { metric: 'storage.write_bytes', resource: 'storage', category: 'data', unitKind: 'bytes', defaultWindow: 'calendar_month', labelKey: 'admin.quotas.metrics.objectWriteVolume', fallbackLabel: 'Object Write Volume' },
  { metric: 'storage.max_object_bytes', resource: 'storage', category: 'data', unitKind: 'bytes', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.objectMaxSize', fallbackLabel: 'Max Object Size' },
  { metric: 'documentDatabase.stored_bytes', resource: 'documentDatabase', category: 'data', unitKind: 'bytes', defaultWindow: 'gauge', labelKey: 'admin.quotas.metrics.docDbStorage', fallbackLabel: 'Database Storage' },
  { metric: 'documentDatabase.write_ops', resource: 'documentDatabase', category: 'data', unitKind: 'count', defaultWindow: 'day', labelKey: 'admin.quotas.metrics.docDbWrites', fallbackLabel: 'Database Write Operations' },
  { metric: 'documentDatabase.write_ops_per_min', resource: 'documentDatabase', category: 'data', unitKind: 'rpm', defaultWindow: 'minute', labelKey: 'admin.quotas.metrics.docDbWritesRpm', fallbackLabel: 'Database Writes per Minute' },
  { metric: 'documentDatabase.max_doc_bytes', resource: 'documentDatabase', category: 'data', unitKind: 'bytes', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.docDbMaxDoc', fallbackLabel: 'Max Document Size' },
  { metric: 'kvStore.stored_bytes', resource: 'kvStore', category: 'data', unitKind: 'bytes', defaultWindow: 'gauge', labelKey: 'admin.quotas.metrics.kvStorage', fallbackLabel: 'Key-Value Storage' },
  { metric: 'kvStore.write_ops', resource: 'kvStore', category: 'data', unitKind: 'count', defaultWindow: 'day', labelKey: 'admin.quotas.metrics.kvWrites', fallbackLabel: 'Key-Value Write Operations' },
  { metric: 'kvStore.write_ops_per_min', resource: 'kvStore', category: 'data', unitKind: 'rpm', defaultWindow: 'minute', labelKey: 'admin.quotas.metrics.kvWritesRpm', fallbackLabel: 'Key-Value Writes per Minute' },
  { metric: 'kvStore.max_value_bytes', resource: 'kvStore', category: 'data', unitKind: 'bytes', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.kvMaxValue', fallbackLabel: 'Max Key-Value Size' },

  { metric: 'fs.run_write_bytes', resource: 'runtime.fs', category: 'workspace', unitKind: 'bytes', defaultWindow: 'per_execution', labelKey: 'admin.quotas.metrics.fsRunWrites', fallbackLabel: 'Filesystem Writes per Run' },
  { metric: 'fs.max_single_write_bytes', resource: 'runtime.fs', category: 'workspace', unitKind: 'bytes', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.fsMaxWrite', fallbackLabel: 'Max Single File Write' },
  { metric: 'notifier.deliveries', resource: 'notifier', category: 'workspace', unitKind: 'count', defaultWindow: 'day', labelKey: 'admin.quotas.metrics.notifierDeliveries', fallbackLabel: 'Notification Deliveries' },
  { metric: 'eventBus.publishes_per_min', resource: 'eventBus', category: 'workspace', unitKind: 'rpm', defaultWindow: 'minute', labelKey: 'admin.quotas.metrics.eventBusRpm', fallbackLabel: 'Event Publishes per Minute' },
  { metric: 'eventBus.max_payload_bytes', resource: 'eventBus', category: 'workspace', unitKind: 'bytes', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.eventBusMaxPayload', fallbackLabel: 'Max Event Payload Size' },
  { metric: 'cache.max_value_bytes', resource: 'cache', category: 'workspace', unitKind: 'bytes', defaultWindow: 'per_call', labelKey: 'admin.quotas.metrics.cacheMaxValue', fallbackLabel: 'Max Cache Entry Size' },
] as const;

const METRIC_META_MAP = new Map<QuotaMetric, QuotaMetricMeta>(
  QUOTA_METRICS_META.map((m) => [m.metric, m]),
);

export function getQuotaMetricMeta(metric: QuotaMetric): QuotaMetricMeta {
  return METRIC_META_MAP.get(metric) ?? {
    metric,
    resource: 'llm',
    category: 'workspace',
    unitKind: 'count',
    defaultWindow: 'day',
    labelKey: 'admin.quotas.metrics.generic',
    fallbackLabel: 'Resource Limit',
  };
}

export function getAllowedWindowsForMetric(metric: QuotaMetric): QuotaWindow[] {
  const meta = getQuotaMetricMeta(metric);
  if (meta.defaultWindow === 'gauge') {
    return ['gauge'];
  }
  if (meta.defaultWindow === 'per_call') {
    return ['per_call'];
  }
  if (meta.defaultWindow === 'minute') {
    return ['minute'];
  }
  return ['minute', 'hour', 'day', 'calendar_month', 'per_execution'];
}

export function getDefaultMetricForResource(resource: string): QuotaMetric | null {
  const match = QUOTA_METRICS_META.find((m) => m.resource === resource);
  return match ? match.metric : null;
}

// ── BigInt-safe unit conversion & formatting ─────────────────────────────────

const NANO_PER_USD = 1_000_000_000n;
const KIB = 1024n;
const MIB = 1024n * 1024n;
const GIB = 1024n * 1024n * 1024n;

export function safeBigInt(value: string | undefined | null): bigint {
  if (!value || !/^-?\d+$/.test(value.trim())) {
    return 0n;
  }
  try {
    return BigInt(value.trim());
  } catch {
    return 0n;
  }
}

export function formatNanoUsd(nanoStr: string | undefined | null): string {
  const raw = safeBigInt(nanoStr);
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const dollars = abs / NANO_PER_USD;
  const rem = abs % NANO_PER_USD;
  if (rem === 0n) {
    return `${neg ? '-' : ''}$${dollars.toLocaleString('en-US')}`;
  }
  const fracAll = rem.toString().padStart(9, '0');
  const cents = fracAll.slice(0, 2);
  const tail = fracAll.slice(2).replace(/0+$/, '');
  if (dollars === 0n && cents === '00' && tail.length > 0) {
    const trimmed = fracAll.replace(/0+$/, '');
    const sig = trimmed.slice(0, Math.min(trimmed.length, 6));
    return `${neg ? '-' : ''}$0.${sig}`;
  }
  const frac = dollars >= 100n && tail.length === 0 ? cents : (tail.length > 0 && dollars === 0n ? `${cents}${tail.slice(0, 2)}` : cents);
  return `${neg ? '-' : ''}$${dollars.toLocaleString('en-US')}.${frac}`;
}

export function nanoUsdToEditableString(nanoStr: string | undefined | null): string {
  const raw = safeBigInt(nanoStr);
  const abs = raw < 0n ? -raw : raw;
  const dollars = abs / NANO_PER_USD;
  const frac = (abs % NANO_PER_USD).toString().padStart(9, '0').replace(/0+$/, '');
  return frac ? `${dollars}.${frac}` : dollars.toString();
}

export function parseDecimalUsdToNano(input: string): string | null {
  const trimmed = input.trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,9})?$/.test(trimmed)) {
    return null;
  }
  const [wholePart = '0', fracPart = ''] = trimmed.split('.');
  const nano = BigInt(wholePart) * NANO_PER_USD + BigInt(fracPart.padEnd(9, '0'));
  return nano.toString();
}

export function formatBytesHuman(bytesStr: string | undefined | null): string {
  const bytes = safeBigInt(bytesStr);
  if (bytes >= GIB) {
    const whole = bytes / GIB;
    const rem = ((bytes % GIB) * 10n) / GIB;
    return rem > 0n ? `${whole}.${rem} GiB` : `${whole} GiB`;
  }
  if (bytes >= MIB) {
    const whole = bytes / MIB;
    const rem = ((bytes % MIB) * 10n) / MIB;
    return rem > 0n ? `${whole}.${rem} MiB` : `${whole} MiB`;
  }
  if (bytes >= KIB) {
    const whole = bytes / KIB;
    return `${whole} KiB`;
  }
  return `${bytes.toString()} B`;
}

export function bytesToEditable(bytesStr: string | undefined | null): { value: string; unit: 'GiB' | 'MiB' | 'B' } {
  const bytes = safeBigInt(bytesStr);
  if (bytes >= GIB && bytes % GIB === 0n) {
    return { value: (bytes / GIB).toString(), unit: 'GiB' };
  }
  if (bytes >= MIB && bytes % MIB === 0n) {
    return { value: (bytes / MIB).toString(), unit: 'MiB' };
  }
  if (bytes >= GIB) {
    const scaled = Number(bytes) / Number(GIB);
    return { value: scaled.toFixed(2).replace(/\.?0+$/, ''), unit: 'GiB' };
  }
  if (bytes >= MIB) {
    const scaled = Number(bytes) / Number(MIB);
    return { value: scaled.toFixed(2).replace(/\.?0+$/, ''), unit: 'MiB' };
  }
  return { value: bytes.toString(), unit: 'B' };
}

export function parseBytesToCanonical(input: string, unit: 'GiB' | 'MiB' | 'B'): string | null {
  const trimmed = input.trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(trimmed)) {
    return null;
  }
  if (unit === 'B') {
    if (trimmed.includes('.')) {
      return null;
    }
    return BigInt(trimmed).toString();
  }
  const factor = unit === 'GiB' ? GIB : MIB;
  const [wholePart = '0', fracPart = ''] = trimmed.split('.');
  const denom = 10n ** BigInt(fracPart.length);
  const bytes = (BigInt(wholePart) * factor) + (fracPart ? (BigInt(fracPart) * factor) / denom : 0n);
  return bytes.toString();
}

export function formatCanonicalValue(metric: QuotaMetric, valueStr: string | undefined | null): string {
  const meta = getQuotaMetricMeta(metric);
  if (meta.unitKind === 'usd') {
    return formatNanoUsd(valueStr);
  }
  if (meta.unitKind === 'bytes') {
    return formatBytesHuman(valueStr);
  }
  const num = safeBigInt(valueStr);
  if (meta.unitKind === 'vectors') {
    if (num >= 1000n && num % 1000n === 0n) {
      return `${(num / 1000n).toLocaleString('en-US')}k`;
    }
    return num.toLocaleString('en-US');
  }
  if (meta.unitKind === 'rpm') {
    return `${num.toLocaleString('en-US')} rpm`;
  }
  return num.toLocaleString('en-US');
}

export function computeBoostPlus25Canonical(limitCanonical: string): string {
  const base = safeBigInt(limitCanonical);
  if (base <= 0n) {
    return '0';
  }
  const delta = (base + 3n) / 4n; // ceil(base * 0.25)
  return (delta > 0n ? delta : 1n).toString();
}

export function computeBarSegments(balance: {
  effectiveLimit?: string;
  effectiveLimitNano?: string;
  settled?: string;
  settledNano?: string;
  held?: string;
  heldNano?: string;
  available?: string;
  availableNano?: string;
}): { settledPct: number; heldPct: number; availablePct: number } {
  const limit = safeBigInt(balance.effectiveLimitNano ?? balance.effectiveLimit);
  if (limit <= 0n) {
    return { settledPct: 100, heldPct: 0, availablePct: 0 };
  }
  const settled = safeBigInt(balance.settledNano ?? balance.settled);
  const held = safeBigInt(balance.heldNano ?? balance.held);
  const settledPct = Math.min(100, Math.max(0, Number((settled * 1000n) / limit) / 10));
  const heldPct = Math.min(Math.max(0, 100 - settledPct), Math.max(0, Number((held * 1000n) / limit) / 10));
  const availablePct = Math.max(0, Math.round((100 - settledPct - heldPct) * 10) / 10);
  return { settledPct, heldPct, availablePct };
}

export function extractQuotaErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const body = (err as { body?: { error?: string | { message?: string }; message?: string } }).body;
    if (body?.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim()) {
      return body.error.message;
    }
    if (typeof body?.error === 'string' && body.error.trim()) {
      return body.error;
    }
    if (typeof body?.message === 'string' && body.message.trim()) {
      return body.message;
    }
    if (err instanceof Error && err.message.trim()) {
      const msg = err.message.trim();
      if (/^(failed to fetch|load failed|networkerror\b|fetch failed|http 5\d\d$)/i.test(msg)) {
        return fallback;
      }
      return msg;
    }
  }
  return fallback;
}

export function formatUtcResetShort(iso: string, noResetLabel = 'no reset'): string {
  if (!iso || iso === 'never') {
    return noResetLabel;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

// ── REST API wrappers (authClient prefixes /api automatically) ───────────────

export function fetchAdminQuotas(): Promise<AdminQuotasResponseDto> {
  return authClient.fetch<AdminQuotasResponseDto>('/v1/admin/quotas');
}

export function createAdminQuotaPolicy(payload: QuotaPolicyMutationPayload): Promise<{ policy: QuotaPolicyDto }> {
  return authClient.fetch<{ policy: QuotaPolicyDto }>('/v1/admin/quotas', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateAdminQuotaPolicy(
  policyId: string,
  payload: Partial<QuotaPolicyMutationPayload>,
): Promise<{ policy: QuotaPolicyDto }> {
  return authClient.fetch<{ policy: QuotaPolicyDto }>(`/v1/admin/quotas/${encodeURIComponent(policyId)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function deleteAdminQuotaPolicy(policyId: string): Promise<{ ok?: boolean; policy?: QuotaPolicyDto }> {
  return authClient.fetch<{ ok?: boolean; policy?: QuotaPolicyDto }>(`/v1/admin/quotas/${encodeURIComponent(policyId)}`, {
    method: 'DELETE',
  });
}

export function resetAdminQuotaWindow(policyId: string, reason?: string): Promise<unknown> {
  return authClient.fetch(`/v1/admin/quotas/${encodeURIComponent(policyId)}/reset-window`, {
    method: 'POST',
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export function boostAdminQuotaPolicy(
  policyId: string,
  payload: { deltaCanonical?: string; deltaUsd?: string; reason?: string; expiresAtMs?: number },
): Promise<{ policy: QuotaPolicyDto }> {
  return authClient.fetch<{ policy: QuotaPolicyDto }>(`/v1/admin/quotas/${encodeURIComponent(policyId)}/boost`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function previewQuotaPreset(presetId: QuotaPresetId): Promise<QuotaPresetPreviewResponseDto> {
  return authClient.fetch<QuotaPresetPreviewResponseDto>(
    `/v1/admin/quotas/presets/${encodeURIComponent(presetId)}/preview`,
    { method: 'POST', body: JSON.stringify({}) },
  );
}

export function applyQuotaPreset(presetId: QuotaPresetId): Promise<QuotaPresetApplyResponseDto> {
  return authClient.fetch<QuotaPresetApplyResponseDto>(
    `/v1/admin/quotas/presets/${encodeURIComponent(presetId)}`,
    { method: 'POST', body: JSON.stringify({}) },
  );
}

export function undoQuotaPolicyRevision(payload?: { targetRevision?: number }): Promise<QuotaUndoResponseDto> {
  return authClient.fetch<QuotaUndoResponseDto>('/v1/admin/quotas/undo', {
    method: 'POST',
    body: JSON.stringify(payload ?? {}),
  });
}

export function reconcileAdminQuotas(): Promise<QuotaReconcileResponseDto> {
  return authClient.fetch<QuotaReconcileResponseDto>('/v1/admin/quotas/reconcile', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function fetchQuotaBacktest(params: {
  metric: QuotaMetric;
  limit: string;
  window: QuotaWindow;
}): Promise<QuotaBacktestResponseDto> {
  const qs = new URLSearchParams({
    metric: params.metric,
    limit: params.limit,
    window: params.window,
  });
  return authClient.fetch<QuotaBacktestResponseDto>(`/v1/admin/quotas/backtest?${qs.toString()}`);
}

export function fetchProjectQuotas(projectId: string): Promise<ProjectQuotasResponseDto> {
  return authClient.fetch<ProjectQuotasResponseDto>(`/v1/projects/${encodeURIComponent(projectId)}/quotas`);
}

export function createProjectQuotaPolicy(
  projectId: string,
  payload: QuotaPolicyMutationPayload,
): Promise<{ policy: QuotaPolicyDto }> {
  return authClient.fetch<{ policy: QuotaPolicyDto }>(`/v1/projects/${encodeURIComponent(projectId)}/quotas`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateProjectQuotaPolicy(
  projectId: string,
  policyId: string,
  payload: Partial<QuotaPolicyMutationPayload>,
): Promise<{ policy: QuotaPolicyDto }> {
  return authClient.fetch<{ policy: QuotaPolicyDto }>(
    `/v1/projects/${encodeURIComponent(projectId)}/quotas/${encodeURIComponent(policyId)}`,
    { method: 'PUT', body: JSON.stringify(payload) },
  );
}

export function deleteProjectQuotaPolicy(projectId: string, policyId: string): Promise<unknown> {
  return authClient.fetch(
    `/v1/projects/${encodeURIComponent(projectId)}/quotas/${encodeURIComponent(policyId)}`,
    { method: 'DELETE' },
  );
}

export function resetProjectQuotaWindow(projectId: string, policyId: string, reason?: string): Promise<unknown> {
  return authClient.fetch(
    `/v1/projects/${encodeURIComponent(projectId)}/quotas/${encodeURIComponent(policyId)}/reset-window`,
    { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) },
  );
}

export function reconcileProjectQuotas(projectId: string): Promise<QuotaReconcileResponseDto> {
  return authClient.fetch<QuotaReconcileResponseDto>(
    `/v1/projects/${encodeURIComponent(projectId)}/quotas/reconcile`,
    { method: 'POST', body: JSON.stringify({}) },
  );
}

export function approveProjectBoostRequest(
  projectId: string,
  requestId: string,
  note?: string,
): Promise<unknown> {
  return authClient.fetch(
    `/v1/projects/${encodeURIComponent(projectId)}/quotas/boost-requests/${encodeURIComponent(requestId)}/approve`,
    { method: 'POST', body: JSON.stringify(note ? { note } : {}) },
  );
}

export function declineProjectBoostRequest(
  projectId: string,
  requestId: string,
  note?: string,
): Promise<unknown> {
  return authClient.fetch(
    `/v1/projects/${encodeURIComponent(projectId)}/quotas/boost-requests/${encodeURIComponent(requestId)}/decline`,
    { method: 'POST', body: JSON.stringify(note ? { note } : {}) },
  );
}

export function fetchProjectStorageBreakdown(
  projectId: string,
  prefix?: string,
): Promise<StorageBreakdownResponseDto> {
  const qs = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
  return authClient.fetch<StorageBreakdownResponseDto>(
    `/v1/projects/${encodeURIComponent(projectId)}/quotas/storage-breakdown${qs}`,
  );
}

export function deleteProjectStoragePrefixes(
  projectId: string,
  prefixes: string[],
): Promise<StorageDeleteResponseDto> {
  return authClient.fetch<StorageDeleteResponseDto>(
    `/v1/projects/${encodeURIComponent(projectId)}/quotas/storage-prefixes`,
    { method: 'DELETE', body: JSON.stringify({ prefixes }) },
  );
}

export function fetchAccountQuotas(projectId?: string): Promise<AccountQuotasResponseDto> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return authClient.fetch<AccountQuotasResponseDto>(`/v1/account/quotas${qs}`);
}

// ── Model & Embedding Pricing Catalog (ADR-0075 Rev 11, S-488) ───────────────

export type PricingResourceDto = 'llm' | 'embeddings';
export type PricingSourceDto =
  | 'override'
  | 'config'
  | 'provider'
  | 'builtin'
  | 'fallback_max'
  | 'unknown';
export type PricingDeleteModeDto = 'remove_override' | 'restore_builtin' | 'delete';

export interface PricingRatesPer1MUsdDto {
  input: string;
  output?: string;
  cachedInput?: string;
  cacheWrite5m?: string;
  cacheWrite1h?: string;
  reasoningOutput?: string;
}

export interface PricingCatalogEntryDto {
  resource: PricingResourceDto;
  providerKey: string;
  modelPattern: string;
  isPattern: boolean;
  source: PricingSourceDto;
  ruleId?: string;
  isFree: boolean;
  hasOverride: boolean;
  hasConfigSeed: boolean;
  hasBuiltin: boolean;
  hasTombstone: boolean;
  ratesPer1MUsd?: PricingRatesPer1MUsdDto;
  sampleCostUsd: string;
  note?: string;
  updatedBy?: string;
  updatedAtMs?: number;
}

export interface UnpricedObservationDto {
  observationId: string;
  resource: PricingResourceDto;
  providerKey: string;
  model: string;
  outcome: 'denied_unpriced' | 'allowed_unpriced' | 'fallback_used';
  count: number;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
}

export interface AdminPricingCatalogResponseDto {
  catalogRevision: string;
  builtinCatalogVersion: string;
  canWritePricing: boolean;
  entries: PricingCatalogEntryDto[];
  detectedUnpriced: UnpricedObservationDto[];
}

export interface EffectivePricingExplainResponseDto {
  decision: {
    catalogRevision: string;
    builtinCatalogVersion: string;
    providerKey: string;
    resolvedModel: string;
    resource: PricingResourceDto;
    matchedRuleId?: string;
    matchedPattern?: string;
    source: PricingSourceDto;
    isPriced: boolean;
    isFree: boolean;
    ratesPer1MUsd?: PricingRatesPer1MUsdDto;
  };
  matchKind?: 'exact' | 'dated_snapshot' | 'prefix';
}

export interface PricingImpactPreviewResponseDto {
  catalogRevision: string;
  affectedModels: Array<{
    resource: PricingResourceDto;
    providerKey: string;
    model: string;
    beforeSource: PricingSourceDto;
    beforeIsFree: boolean;
    beforeInput?: string;
    beforeOutput?: string;
    afterSource: PricingSourceDto;
    afterIsFree: boolean;
    afterInput?: string;
    afterOutput?: string;
  }>;
  affectedCount: number;
  becomesUnpricedCount: number;
  becomesFreeCount: number;
  becomesPaidCount: number;
}

export interface UpsertPricingRulePayload {
  resource: PricingResourceDto;
  providerKey?: string;
  model?: string;
  pattern?: string;
  isFree?: boolean;
  ratesPer1MUsd?: PricingRatesPer1MUsdDto;
  note?: string;
  expectedRevision?: string;
}

export interface DeletePricingRulePayload {
  resource: PricingResourceDto;
  providerKey?: string;
  model?: string;
  pattern?: string;
  mode: PricingDeleteModeDto;
  expectedRevision?: string;
}

const STRICT_RATE_RE = /^(?:0|[1-9]\d{0,4})(?:\.\d{1,9})?$/;

/**
 * Exact BigInt USD-per-1M preview helper for `10,000 in + 2,000 out` (LLM) or
 * `10,000 in` (embeddings). Never collapses a tiny positive cost to `$0.00`.
 */
export function computeSamplePreviewUsd(
  resource: PricingResourceDto,
  inputRateStr: string,
  outputRateStr?: string,
): string | null {
  const toFemtoPer1M = (raw: string): bigint | null => {
    const trimmed = raw.trim();
    if (!STRICT_RATE_RE.test(trimmed)) {
      return null;
    }
    const [whole = '0', frac = ''] = trimmed.split('.');
    const val = BigInt(whole + frac.padEnd(15, '0'));
    if (val > 10_000n * 1_000_000_000_000_000n) {
      return null;
    }
    return val;
  };
  const inPer1M = toFemtoPer1M(inputRateStr);
  if (inPer1M === null) {
    return null;
  }
  let totalFemto = (inPer1M / 1_000_000n) * 10_000n;
  if (resource === 'llm') {
    const outPer1M = toFemtoPer1M(outputRateStr ?? '');
    if (outPer1M === null) {
      return null;
    }
    totalFemto += (outPer1M / 1_000_000n) * 2_000n;
  }
  if (totalFemto === 0n) {
    return '$0';
  }
  const whole = totalFemto / 1_000_000_000_000_000n;
  const frac = (totalFemto % 1_000_000_000_000_000n)
    .toString()
    .padStart(15, '0')
    .replace(/0+$/, '');
  return frac.length > 0 ? `$${whole.toString()}.${frac}` : `$${whole.toString()}`;
}

export function formatTariffRateUsd(rate: string | undefined): string {
  if (!rate) {
    return '—';
  }
  const trimmed = rate.trim();
  if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return `$${trimmed}`;
  }
  const [whole = '0', frac = ''] = trimmed.split('.');
  const stripped = frac.replace(/0+$/, '');
  if (stripped.length === 0) {
    return `$${whole}.00`;
  }
  if (stripped.length === 1) {
    return `$${whole}.${stripped}0`;
  }
  return `$${whole}.${stripped}`;
}

function unwrapData<T>(res: unknown): T {
  if (res && typeof res === 'object' && 'data' in res && (res as { data?: unknown }).data !== undefined) {
    return (res as { data: T }).data;
  }
  return res as T;
}

export async function fetchAdminPricingCatalog(): Promise<AdminPricingCatalogResponseDto> {
  const res = await authClient.fetch<AdminPricingCatalogResponseDto | { data: AdminPricingCatalogResponseDto }>(
    '/v1/admin/quotas/pricing',
  );
  return unwrapData<AdminPricingCatalogResponseDto>(res);
}

export async function fetchEffectivePricing(params: {
  resource: PricingResourceDto;
  provider?: string;
  model: string;
}): Promise<EffectivePricingExplainResponseDto> {
  const qs = new URLSearchParams({
    resource: params.resource,
    model: params.model,
    ...(params.provider && params.provider !== '*' ? { provider: params.provider } : {}),
  });
  const res = await authClient.fetch<EffectivePricingExplainResponseDto | { data: EffectivePricingExplainResponseDto }>(
    `/v1/quotas/pricing/effective?${qs.toString()}`,
  );
  return unwrapData<EffectivePricingExplainResponseDto>(res);
}

export async function previewPricingMutation(payload: {
  operation: 'upsert' | 'delete' | 'reset_all';
  resource?: PricingResourceDto;
  providerKey?: string;
  model?: string;
  pattern?: string;
  isFree?: boolean;
  ratesPer1MUsd?: PricingRatesPer1MUsdDto;
  mode?: PricingDeleteModeDto;
}): Promise<PricingImpactPreviewResponseDto> {
  const res = await authClient.fetch<PricingImpactPreviewResponseDto | { data: PricingImpactPreviewResponseDto }>(
    '/v1/admin/quotas/pricing/preview',
    { method: 'POST', body: JSON.stringify(payload) },
  );
  return unwrapData<PricingImpactPreviewResponseDto>(res);
}

export async function upsertPricingRule(
  payload: UpsertPricingRulePayload,
): Promise<{ catalogRevision: string }> {
  const res = await authClient.fetch<{ catalogRevision: string } | { data: { catalogRevision: string } }>(
    '/v1/admin/quotas/pricing',
    {
      method: 'PUT',
      body: JSON.stringify(payload),
      headers: payload.expectedRevision
        ? { 'If-Match': `"pricing-${payload.expectedRevision}"` }
        : undefined,
    },
  );
  return unwrapData<{ catalogRevision: string }>(res);
}

export async function deletePricingRule(
  payload: DeletePricingRulePayload,
): Promise<{ catalogRevision: string }> {
  const res = await authClient.fetch<{ catalogRevision: string } | { data: { catalogRevision: string } }>(
    '/v1/admin/quotas/pricing',
    {
      method: 'DELETE',
      body: JSON.stringify(payload),
      headers: payload.expectedRevision
        ? { 'If-Match': `"pricing-${payload.expectedRevision}"` }
        : undefined,
    },
  );
  return unwrapData<{ catalogRevision: string }>(res);
}

export async function resetAllPricingOverrides(
  expectedRevision?: string,
): Promise<{ catalogRevision: string; removedCount: number }> {
  const res = await authClient.fetch<
    { catalogRevision: string; removedCount: number } | { data: { catalogRevision: string; removedCount: number } }
  >('/v1/admin/quotas/pricing/reset-all', {
    method: 'POST',
    body: JSON.stringify(expectedRevision ? { expectedRevision } : {}),
    headers: expectedRevision ? { 'If-Match': `"pricing-${expectedRevision}"` } : undefined,
  });
  return unwrapData<{ catalogRevision: string; removedCount: number }>(res);
}
