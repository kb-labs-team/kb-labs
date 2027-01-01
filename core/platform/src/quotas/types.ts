/**
 * @module @kb-labs/core-platform/quotas/types
 *
 * Canonical types, collection names, and client contracts for ADR-0076 (Rev 10)
 * hierarchical adapter quotas, authoritative femto_usd ledger, alerts, and
 * SaaS metering seam.
 */

import type { BaseDocument } from '../adapters/database.js';

// ═══════════════════════════════════════════════════════════════════════════
// COLLECTIONS
// ═══════════════════════════════════════════════════════════════════════════

export const QUOTA_COLLECTIONS = {
  policies: 'quota_policies',
  policyRevisions: 'quota_policy_revisions',
  balances: 'quota_balances',
  reservations: 'quota_reservations',
  usageReceipts: 'quota_usage_receipts',
  ledgerEvents: 'quota_ledger_events',
  windowSnapshots: 'quota_window_snapshots',
  thresholdStates: 'quota_threshold_states',
  alertOutbox: 'quota_alert_outbox',
  storageIntents: 'quota_storage_intents',
  storageLocks: 'quota_storage_locks',
  meteringOutbox: 'quota_metering_outbox',
  incidents: 'quota_incidents',
  boostRequests: 'quota_boost_requests',
  gaugeObjects: 'quota_gauge_objects',
  pricingCatalog: 'quota_pricing_catalog',
  unpricedObservations: 'quota_unpriced_observations',
} as const;

export type QuotaCollectionName =
  (typeof QUOTA_COLLECTIONS)[keyof typeof QUOTA_COLLECTIONS];

// ═══════════════════════════════════════════════════════════════════════════
// ENUMS & IDENTIFIERS
// ═══════════════════════════════════════════════════════════════════════════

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

export type QuotaSubjectKind =
  | 'user'
  | 'automation'
  | 'app'
  | 'service'
  | 'system';

export type QuotaFundingClass = 'caller' | 'platform_system';

export type QuotaUnpricedModelPolicy = 'deny' | 'configured_max_rate';

export type QuotaReservationState =
  | 'reserved'
  | 'dispatched'
  | 'pending_reconciliation'
  | 'settled'
  | 'released'
  | 'expired_unstarted';

export type QuotaUsageStatus =
  | 'verified'
  | 'finalized_conservative_ceiling'
  | 'zero_liability'
  | 'estimated_warn';

export type QuotaLedgerEventType =
  | 'reserve'
  | 'dispatch'
  | 'settle'
  | 'release'
  | 'expire_unstarted'
  | 'pending_reconciliation'
  | 'adjust'
  | 'reset'
  | 'boost'
  | 'overage_debt'
  | 'overage_reversal'
  | 'surplus_credit'
  | 'reconciliation_anomaly';

export type QuotaAlertChannelStatus =
  | 'pending'
  | 'delivered'
  | 'skipped_no_channel'
  | 'failed';

export type QuotaStorageIntentPhase =
  | 'copying_dst'
  | 'dst_committed_deleting_src'
  | 'completed'
  | 'superseded_by_governed_mutation'
  | 'superseded_manual_review';

export type QuotaIncidentKind =
  | 'reconciliation_anomaly'
  | 'pricing_mismatch'
  | 'partial_storage_recovery';

export type QuotaBoostRequestStatus =
  | 'pending'
  | 'approved'
  | 'declined'
  | 'expired'
  | 'superseded';

export type ParentQuotaHealth = 'healthy' | 'approaching' | 'exhausted';

export type QuotaMeteringOutboxMode = 'disabled' | 'enabled';

export type QuotaAccountingMode =
  | 'authoritative_pre_commit'
  | 'authoritative_flow'
  | 'monitored_reconciled'
  | 'burst_kv'
  | 'per_call'
  | 'per_execution';

// ═══════════════════════════════════════════════════════════════════════════
// DURABLE RECORD TYPES (IDocumentDatabase)
//
// All bigint quantities are persisted as canonical base-10 integer strings to
// avoid IEEE-754 precision loss above 2^53.
// ═══════════════════════════════════════════════════════════════════════════

export interface QuotaBoostGrant {
  deltaCanonical: string;
  grantedBy: string;
  grantedAtMs: number;
  expiresAtMs?: number;
  reason?: string;
}

export interface QuotaPolicyRecord extends BaseDocument {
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
  /** Canonical base-10 integer limit (nano_usd for ai.cost_nano_usd, bytes/items/tokens otherwise). */
  limitCanonical: string;
  thresholdsPct: number[];
  boost?: QuotaBoostGrant;
  unpricedModelPolicy: QuotaUnpricedModelPolicy;
  maxFallbackRatePer1MUsd?: string;
  revision: number;
  archivedAtMs?: number;
}

export interface QuotaPolicyRevisionRecord extends BaseDocument {
  revisionKey: string;
  policyRevision: number;
  updatedAtMs: number;
}

export interface QuotaBalanceRecord extends BaseDocument {
  balanceId: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  windowBucketKey: string;
  resetGeneration: number;
  /** Canonical base-10 integer string. */
  settledNano: string;
  /** Canonical base-10 integer string (femto_usd). */
  heldFemto: string;
  /** Canonical base-10 integer string (femto_usd). Distinct from derived warn-mode policyOverageNano. */
  providerMismatchDebtFemto: string;
  /** Canonical base-10 integer string (0 <= carry < 1_000_000). */
  fractionalCarryFemto: string;
  monotonicSeq: number;
  revision: number;
}

export interface QuotaReservationAllocation {
  balanceId: string;
  policyId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
  window: QuotaWindow;
  windowBucketKey: string;
  resetGeneration: number;
  mode: QuotaMode;
  /** Effective limit in femto_usd (or scaled units) at admission time. */
  effectiveLimitFemto: string;
  thresholdsPct: number[];
  /** Canonical base-10 integer string (femto_usd). */
  heldFemto: string;
}

export interface QuotaReservationRecord extends BaseDocument {
  reservationId: string;
  operationId: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  subjectKind: QuotaSubjectKind;
  subjectId: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  state: QuotaReservationState;
  ownerEpoch: number;
  activeAttemptEpoch: number;
  leaseExpiresAtMs: number;
  reconciliationStartedAtMs?: number;
  pricingRevision: string;
  effectivePolicyRevision: string;
  /** Immutable pinned tariff decision captured at admission time (`tx1`). */
  pricingDecision?: PricingDecision;
  requestedHoldFemto: string;
  /** Per-token fallback rate (femto_usd/token) captured when `configured_max_rate` admitted an unpriced model. */
  fallbackFemtoPerToken?: string;
  allocations: QuotaReservationAllocation[];
  settledAtMs?: number;
  releasedAtMs?: number;
  releaseReason?: string;
}

export interface QuotaReceiptAllocationSnapshot {
  balanceId: string;
  policyId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
  window: QuotaWindow;
  windowBucketKey: string;
  resetGeneration: number;
  heldFemto: string;
}

export interface QuotaUsageReceiptRecord extends BaseDocument {
  receiptId: string;
  reservationId: string;
  operationId: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  subjectKind: QuotaSubjectKind;
  subjectId: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  provider?: string;
  model?: string;
  inputTokens?: number;
  cachedReadTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  providerCostUsd?: string;
  /** Exact verbatim provider-reported cost converted to femto_usd (string integer). */
  reportedProviderCostFemto?: string;
  pricingSource: CanonicalUsageRecord['pricingSource'];
  pricingRevision: string;
  /** Immutable pinned tariff decision copied from the reservation at settlement (`tx2`). */
  pricingDecision?: PricingDecision;
  usageStatus: QuotaUsageStatus;
  pricingMismatch: boolean;
  /** Held ceiling at admission (femto_usd string). */
  heldFemto: string;
  /** Base settled amount <= heldFemto (femto_usd string). */
  settledFemto: string;
  /** Excess over heldFemto accrued to providerMismatchDebtFemto (femto_usd string). */
  overageFemto: string;
  /** Invariant: totalChargedFemto === settledFemto + overageFemto. */
  totalChargedFemto: string;
  correctionEpoch: number;
  allocationSnapshots: QuotaReceiptAllocationSnapshot[];
  appliedCorrectionIds: string[];
  expiresAtMs: number;
}

export interface QuotaLedgerEventRecord extends BaseDocument {
  eventId: string;
  monotonicSeq: number;
  type: QuotaLedgerEventType;
  installationId: string;
  tenantId: string;
  projectId: string;
  scopeKey: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  windowBucketKey: string;
  resetGeneration: number;
  reservationId?: string;
  receiptId?: string;
  correctionId?: string;
  policyId?: string;
  amountFemto: string;
  actorId?: string;
  reason?: string;
  occurredAtMs: number;
}

export interface QuotaWindowSnapshotRecord extends BaseDocument {
  snapshotId: string;
  scopeKey: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  windowBucketKey: string;
  resetGeneration: number;
  settledNano: string;
  heldFemto: string;
  providerMismatchDebtFemto: string;
  fractionalCarryFemto: string;
  snapshotWatermarkSeq: number;
  capturedAtMs: number;
}

export interface QuotaThresholdStateRecord extends BaseDocument {
  thresholdStateKey: string;
  policyId: string;
  scopeKey: string;
  windowBucketKey: string;
  resetGeneration: number;
  thresholdPct: number;
  state: 'armed' | 'crossed';
  alertGeneration: number;
  lastFiredAtMs: number;
}

export interface QuotaAlertChannelDelivery {
  alertDeliveryId: string;
  status: QuotaAlertChannelStatus;
  attempts: number;
  lastError?: string;
  deliveredAtMs?: number;
}

export interface QuotaAlertOutboxRecord extends BaseDocument {
  alertId: string;
  eventName:
    | 'quota.threshold_crossed'
    | 'quota.exhausted'
    | 'quota.reconciliation_anomaly'
    | 'quota.pricing_mismatch'
    | 'quota.partial_storage_recovery';
  severity: 'info' | 'warning' | 'critical';
  installationId: string;
  tenantId: string;
  projectId: string;
  scopeKey: string;
  resource?: QuotaResource;
  metric?: QuotaMetric;
  windowBucketKey?: string;
  resetGeneration?: number;
  thresholdPct?: number;
  alertGeneration?: number;
  summary: string;
  channels: Record<string, QuotaAlertChannelDelivery>;
  occurredAtMs: number;
}

export interface QuotaStorageIntentRecord extends BaseDocument {
  intentId: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  scopeKey: string;
  srcPhysical: string;
  dstPhysical: string;
  srcETag: string;
  srcVersionId?: string;
  srcSize: string;
  dstETag?: string;
  dstVersionId?: string;
  phase: QuotaStorageIntentPhase;
  ownerEpoch: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface QuotaStorageLockRecord extends BaseDocument {
  lockKey: string;
  ownerId: string;
  fencingToken: number;
  leaseExpiresAtMs: number;
}

export interface QuotaIncidentRecord extends BaseDocument {
  incidentId: string;
  kind: QuotaIncidentKind;
  severity: 'warning' | 'critical';
  installationId: string;
  tenantId: string;
  projectId: string;
  scopeKey: string;
  reservationId?: string;
  receiptId?: string;
  intentId?: string;
  summary: string;
  details: Record<string, string>;
  resolved: boolean;
  occurredAtMs: number;
}

export interface QuotaBoostRequestRecord extends BaseDocument {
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
  status: QuotaBoostRequestStatus;
  revision: number;
  resolvedBy?: string;
  resolvedAtMs?: number;
  expiresAtMs?: number;
}

export interface QuotaMeteringOutboxRecord extends BaseDocument {
  outboxId: string;
  ingestSeq: number;
  receiptId: string;
  operationId: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  subjectKind: QuotaSubjectKind;
  subjectId: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  quantityCanonical: string;
  unit: string;
  status: 'pending' | 'projected' | 'failed';
  occurredAtMs: number;
  projectedAtMs?: number;
}

export interface QuotaGaugeObjectAllocation {
  balanceId: string;
  policyId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
  windowBucketKey: string;
  resetGeneration: number;
  amountCanonical: string;
}

export interface QuotaGaugeObjectRecord extends BaseDocument {
  gaugeObjectId: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  objectKey: string;
  sizeCanonical: string;
  allocations: QuotaGaugeObjectAllocation[];
  updatedAtMs: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// CONTEXT, USAGE & CLIENT CONTRACTS
// ═══════════════════════════════════════════════════════════════════════════

export interface BillingContext {
  installationId: string;
  mode: 'local' | 'secured';
  tenantId: string;
  projectId: string;
  subjectKind: QuotaSubjectKind;
  subjectId: string;
  credentialKind: string;
  credentialId: string;
  executingPluginId: string;
  executionId: string;
  operationId: string;
  fundingClass: QuotaFundingClass;
  settlementOwner: boolean;
}

export interface AdapterAccountingCapabilities {
  surface: QuotaResource;
  metric: QuotaMetric;
  mode: QuotaAccountingMode;
  supportsHardEnforcement: boolean;
  supportsAtomicPreCommitBytes?: boolean;
  sharedSqliteHandle?: boolean;
  reason?: string;
}

export type PricingSource =
  | 'override'
  | 'config'
  | 'provider'
  | 'builtin'
  | 'fallback_max'
  | 'unknown';

export type PricingResource = 'llm' | 'embeddings';

export type PricingCatalogRuleKind =
  | 'override'
  | 'config_seed'
  | 'restore_builtin_tombstone';

export type PricingMatchKind = 'exact' | 'dated_snapshot' | 'prefix';

export interface SerializedPricingRatesPer1MUsd {
  input: string;
  output?: string;
  cachedInput?: string;
  cacheWrite5m?: string;
  cacheWrite1h?: string;
  reasoningOutput?: string;
}

export interface SerializedPricingRatesFemto {
  uncachedInputFemtoPerToken: string;
  visibleOutputFemtoPerToken: string;
  cacheReadFemtoPerToken: string;
  cacheWrite5mFemtoPerToken: string;
  cacheWrite1hFemtoPerToken: string;
  reasoningOutputFemtoPerToken: string;
}

/**
 * Immutable tariff decision pinned at admission (`tx1`) and copied to the
 * durable financial receipt (`tx2`). All integer amounts serialize as decimal
 * strings to prevent IEEE-754 precision loss.
 */
export interface PricingDecision {
  schemaVersion: 1;
  catalogRevision: string;
  builtinCatalogVersion: string;
  providerKey: string;
  resolvedModel: string;
  resource: PricingResource;
  matchedRuleId?: string;
  matchedPattern?: string;
  source: PricingSource;
  isPriced: boolean;
  isFree: boolean;
  ratesFemto: SerializedPricingRatesFemto;
  ratesPer1MUsd?: SerializedPricingRatesPer1MUsd;
  providerCostPolicy: 'ignore' | 'trusted';
}

export interface QuotaPricingCatalogRecord extends BaseDocument {
  ruleId: string;
  installationId: string;
  resource: PricingResource;
  providerKey: string;
  modelPattern: string;
  canonicalKey: string;
  isPattern: boolean;
  kind: PricingCatalogRuleKind;
  isFree: boolean;
  ratesPer1MUsd?: SerializedPricingRatesPer1MUsd;
  ratesFemto?: SerializedPricingRatesFemto;
  seedFingerprint?: string;
  note?: string;
  updatedBy: string;
  updatedAtMs: number;
  revision: number;
}

export type UnpricedObservationOutcome =
  | 'denied_unpriced'
  | 'allowed_unpriced'
  | 'fallback_used';

export interface QuotaUnpricedObservationRecord extends BaseDocument {
  observationId: string;
  installationId: string;
  tenantId: string;
  resource: PricingResource;
  providerKey: string;
  model: string;
  canonicalKey: string;
  outcome: UnpricedObservationOutcome;
  count: number;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
}

export interface CanonicalUsageRecord {
  provider: string;
  model: string;
  inputTokens: number;
  cachedReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  /** Verbatim provider cost string in USD (<= 15 fractional digits). */
  providerCostUsd?: string;
  pricingSource: PricingSource;
  pricingRevision?: string;
  usageStatus: QuotaUsageStatus;
  pricingMismatch?: boolean;
}

/**
 * Structured details carried by `KB_QUOTA_EXCEEDED` error envelopes.
 * Ancestor scope numeric fields (`scopeId`, `effectiveLimit`, `settled`,
 * `held`, `available`) are omitted when redacted for callers outside the scope.
 */
export interface QuotaExceededDetails {
  scopeType: QuotaScopeType;
  scopeId?: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  effectiveLimit?: string;
  settled?: string;
  held?: string;
  available?: string;
  resetsAt: string;
  parentHealth: ParentQuotaHealth;
  retryable: false;
  recoveryActions: readonly string[];
}

export interface CallerQuotaStatusItem {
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

export interface CallerQuotaStatus {
  items: CallerQuotaStatusItem[];
  parentHealth: ParentQuotaHealth;
  volatileKvWarning?: boolean;
  evaluatedAtMs: number;
}

export interface IQuotasClient {
  getStatus(opts?: {
    resource?: QuotaResource;
    projectId?: string;
  }): Promise<CallerQuotaStatus>;
}
