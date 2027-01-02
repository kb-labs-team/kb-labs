/**
 * @module @kb-labs/core-platform/quotas/ledger-engine
 *
 * Authoritative 3-commit `IDocumentDatabase` quota ledger engine implementing
 * ADR-0076 (Rev 10):
 *   - tx1 (`admitAndReserve`): exact `femto_usd` admission, `hard` / `warn`, unpriced deny
 *   - tx_dispatch (`authorizeDispatchAttempt`): pre-I/O credential fence & `activeAttemptEpoch++`
 *   - tx2 (`settleReservation`): fenced settlement, 90d receipt, Euclidean carry, generation-keyed alerts
 *   - 90d receipt-based signed correction CAS with non-negative receipt floor & debt-first reversal
 *   - Class-C `IKVStore` burst limiter with honest volatile fallback
 *   - Read-only `getCallerStatus` with redacted `parentHealth`
 */

import { randomUUID } from 'node:crypto';
import type {
  IDocumentDatabase,
  IDocumentTransaction,
  IKVStore,
} from '../adapters/database.js';
import type { ILogger } from '../adapters/logger.js';
import { PLATFORM_AUDIT_COLLECTION } from '../audit-store.js';
import { createErrorEnvelope } from '../error-envelope/catalog.js';
import { ErrorEnvelopeError } from '../error-envelope/types.js';
import { NoOpLogger } from '../noop/adapters/logger.js';
import {
  createQuotaExceededEnvelope,
  redactQuotaDetailsForCaller,
} from './errors.js';
import {
  FEMTO_PER_NANO,
  ceilFemtoToNano,
  euclideanDivideFemtoToNano,
  floorFemtoToNano,
  parseBigIntString,
  ratePer1MToFemtoPerToken,
} from './femto-math.js';
import { getQuotaPreset, type QuotaPresetId } from './presets.js';
import {
  PricingCatalogService,
  pricingRevisionKey,
  throwPricingRevisionConflict,
} from './pricing-catalog.js';
import {
  buildHierarchyChain,
  buildScopeKey,
  buildUtcWindowBucketKey,
  getNextUtcResetIso,
  normalizeScopeCoordinate,
} from './scope-keys.js';
import {
  QUOTA_COLLECTIONS,
  type BillingContext,
  type CallerQuotaStatus,
  type CallerQuotaStatusItem,
  type CanonicalUsageRecord,
  type ParentQuotaHealth,
  type PricingDecision,
  type QuotaAlertChannelDelivery,
  type QuotaAlertOutboxRecord,
  type QuotaBalanceRecord,
  type QuotaGaugeObjectAllocation,
  type QuotaGaugeObjectRecord,
  type QuotaIncidentRecord,
  type QuotaLedgerEventRecord,
  type QuotaLedgerEventType,
  type QuotaMeteringOutboxMode,
  type QuotaMeteringOutboxRecord,
  type QuotaMetric,
  type QuotaMode,
  type QuotaPolicyRecord,
  type QuotaPolicyRevisionRecord,
  type QuotaReceiptAllocationSnapshot,
  type QuotaReservationAllocation,
  type QuotaReservationRecord,
  type QuotaResource,
  type QuotaScopeType,
  type QuotaThresholdStateRecord,
  type QuotaUnpricedModelPolicy,
  type QuotaUsageReceiptRecord,
  type QuotaUsageStatus,
  type QuotaWindow,
} from './types.js';

export const DEFAULT_RECONCILIATION_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_RESERVATION_LEASE_MS = 5 * 60_000;
export const DEFAULT_RECEIPT_RETENTION_MS = 90 * 86_400_000;
export const DEFAULT_GAUGE_HYSTERESIS_PCT = 10;
export const DEFAULT_GAUGE_COOLDOWN_MS = 60 * 60_000;
export const DEFAULT_LOCAL_POLICY_CACHE_TTL_MS = 250;
const LEDGER_SEQ_KEY = '__ledger_seq__';
const METERING_SEQ_KEY = '__metering_seq__';
const DEFAULT_ALERT_CHANNELS = ['audit', 'activity', 'studio'] as const;

export interface QuotaGovernanceEngineOptions {
  docs: IDocumentDatabase;
  kv?: IKVStore;
  logger?: ILogger;
  now?: () => number;
  /** Defaults to `'disabled'` in Release 1 so 7d reservation pruning never stalls. */
  meteringOutboxMode?: QuotaMeteringOutboxMode;
  /** Channels seeded as `pending` in `quota_alert_outbox`. */
  alertChannels?: readonly string[];
  /** Optional cross-process invalidation probe (e.g. SQLite `PRAGMA data_version`). */
  checkDataVersion?: () => number | string | Promise<number | string>;
  /** TTL for local zero-policy fast-path cache. Capped at 250ms per ADR-0076 §5. */
  localPolicyCacheTtlMs?: number;
  /** True when KV is absent or known volatile (adds `volatileKvWarning: true`). */
  volatileKv?: boolean;
  /** Optional shared installation-scoped pricing catalog instance. */
  pricingCatalog?: PricingCatalogService;
}

export interface UpsertPolicyInput {
  policyId?: string;
  installationId: string;
  tenantId: string;
  projectId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  limitCanonical: string;
  thresholdsPct?: number[];
  unpricedModelPolicy?: QuotaUnpricedModelPolicy;
  maxFallbackRatePer1MUsd?: string;
  actorId?: string;
  nowMs?: number;
}

export interface AdmitAndReserveInput {
  billing: BillingContext;
  resource: QuotaResource;
  metric: QuotaMetric;
  requestedHoldFemto: bigint;
  pricingRevision: string;
  /** Optional immutable pricing decision pinned at admission (`tx1`) and verified against `pricing:${installationId}`. */
  pricingDecision?: PricingDecision;
  model?: string;
  provider?: string;
  isPriced?: boolean;
  /** Token count upper bound used when `isPriced === false` and hard policies allow `configured_max_rate`. */
  fallbackHoldTokens?: number | bigint;
  leaseMs?: number;
  nowMs?: number;
  actorScopeType?: 'user' | 'automation' | 'app';
}

export interface AdmitAndReserveResult {
  admitted: true;
  fastPath: boolean;
  reservation: QuotaReservationRecord | null;
  effectivePolicyRevision: string;
  /** Per-token fallback rate (femto_usd/token) when an unpriced model was admitted under `configured_max_rate`. */
  fallbackFemtoPerToken?: bigint;
  warnings: Array<{
    policyId: string;
    scopeType: QuotaScopeType;
    scopeKey: string;
    metric: QuotaMetric;
    policyOverageFemto: bigint;
  }>;
}

export interface CredentialCheckResult {
  ok: boolean;
  status?: 401 | 403;
  reason?: string;
}

export interface AuthorizeDispatchAttemptInput {
  reservationId: string;
  expectedOwnerEpoch: number;
  /** Must be `0` for initial `reserved -> dispatched`, or current active epoch for retry. */
  expectedAttemptEpoch?: number;
  isRetry?: boolean;
  nowMs?: number;
  verifyActiveCredential?: () => CredentialCheckResult | Promise<CredentialCheckResult>;
}

export interface SettleReservationInput {
  reservationId: string;
  expectedState: 'dispatched' | 'pending_reconciliation';
  expectedOwnerEpoch: number;
  expectedAttemptEpoch: number;
  settledFemto: bigint;
  usageStatus?: QuotaUsageStatus;
  /** Optional verbatim provider cost in femto_usd (string integer) retained for operational review. */
  reportedProviderCostFemto?: string;
  usage?: Partial<CanonicalUsageRecord>;
  nowMs?: number;
}

export type SettleReservationResult =
  | {
      status: 'settled';
      receipt: QuotaUsageReceiptRecord;
      reservation: QuotaReservationRecord;
      pricingMismatch: boolean;
      alertsEnqueued: number;
    }
  | {
      status: 'stale_callback_discarded';
      reservationId: string;
    }
  | {
      status: 'reconciliation_anomaly';
      reservationId: string;
      incidentId: string;
    };

export interface ApplyReceiptCorrectionInput {
  receiptId: string;
  correctionId: string;
  expectedCorrectionEpoch: number;
  signedDeltaFemto: bigint;
  reason: string;
  actorId?: string;
  nowMs?: number;
}

export interface ApplyReceiptCorrectionResult {
  status: 'applied' | 'already_applied';
  receipt: QuotaUsageReceiptRecord;
  overageReversalFemto: bigint;
  settledDeltaFemto: bigint;
  overageAddedFemto: bigint;
}

export interface SweepExpiredLeasesFilter {
  installationId?: string;
  tenantId?: string;
  projectId?: string;
  reconciliationTimeoutMs?: number;
}

export interface SweepExpiredLeasesResult {
  expiredUnstarted: string[];
  movedToPendingReconciliation: string[];
  finalizedConservativeCeiling: string[];
}

export interface ApplyGaugeObjectWriteInput {
  billing: BillingContext;
  resource: QuotaResource;
  metric: QuotaMetric;
  objectKey: string;
  newSizeCanonical: bigint;
  actorScopeType?: QuotaScopeType;
  tx?: IDocumentTransaction;
  nowMs?: number;
}

export interface ApplyGaugeObjectWriteResult {
  gaugeObjectId: string;
  previousSizeCanonical: bigint;
  newSizeCanonical: bigint;
  deltaCanonical: bigint;
  allocations: QuotaGaugeObjectAllocation[];
}

export interface CreditGaugeObjectDeleteInput {
  installationId: string;
  tenantId: string;
  projectId: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  objectKey: string;
  reason?: string;
  tx?: IDocumentTransaction;
  nowMs?: number;
}

export interface CreditGaugeObjectDeleteResult {
  deleted: boolean;
  gaugeObjectId: string;
  creditedCanonical: bigint;
}

export interface AdmitFlowInTxInput {
  billing: BillingContext;
  resource: QuotaResource;
  metric: QuotaMetric;
  amountCanonical: bigint;
  actorScopeType?: QuotaScopeType;
  nowMs?: number;
}

export interface AdmitFlowInTxResult {
  admitted: true;
  matchedPolicies: number;
  warnings: Array<{
    policyId: string;
    scopeType: QuotaScopeType;
    scopeKey: string;
    metric: QuotaMetric;
    policyOverageCanonical: bigint;
  }>;
}

export interface GaugeMeasurement {
  scopeKey?: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  actualCanonical: bigint;
}

export interface ReconcileGaugesInput {
  installationId: string;
  tenantId: string;
  projectId?: string;
  measurements?: GaugeMeasurement[];
  actorId?: string;
  nowMs?: number;
}

export interface ReconcileGaugesItem {
  balanceId: string;
  scopeKey: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  previousCanonical: bigint;
  actualCanonical: bigint;
  deltaCanonical: bigint;
}

export interface ReconcileGaugesResult {
  reconciled: ReconcileGaugesItem[];
  evaluatedAtMs: number;
}

interface MatchedPolicy {
  policy: QuotaPolicyRecord;
  effectiveScopeType: QuotaScopeType;
  effectiveScopeId: string;
  effectiveScopeKey: string;
  effectiveProjectId: string;
}

function buildGaugeObjectId(
  installationId: string,
  tenantId: string,
  projectId: string,
  resource: QuotaResource,
  metric: QuotaMetric,
  objectKey: string,
): string {
  return `${installationId}|${tenantId}|${projectId}|${resource}|${metric}|${objectKey}`;
}

function toActorScopeType(
  scopeType?: QuotaScopeType,
): 'user' | 'automation' | 'app' | undefined {
  return scopeType === 'user' || scopeType === 'automation' || scopeType === 'app'
    ? scopeType
    : undefined;
}

function isOwnQuotaScope(scopeType: QuotaScopeType, scopeId: string, subjectId?: string): boolean {
  const isActorScope =
    scopeType === 'user' || scopeType === 'automation' || scopeType === 'app';
  if (!isActorScope) {
    return false;
  }
  return subjectId === undefined ? true : scopeId === subjectId;
}

export interface BurstLimitCheckInput {
  scopeKey: string;
  resource: QuotaResource;
  metric: QuotaMetric;
  limit: number;
  cost?: number;
  nowMs?: number;
}

export interface BurstLimitCheckResult {
  allowed: boolean;
  current: number;
  limit: number;
  resetsAt: string;
  volatileKvWarning: boolean;
}

export interface PerCallLimitCheckInput {
  resource: QuotaResource;
  metric: QuotaMetric;
  value: bigint;
  limit: bigint;
}

export interface PerCallLimitCheckResult {
  allowed: boolean;
  value: string;
  limit: string;
}

export interface PolicyMutationAuditInput {
  action: string;
  actorId: string;
  tenantId: string;
  projectId?: string;
  policyId?: string;
  details?: Record<string, string>;
  nowMs?: number;
}

interface PolicyCacheEntry {
  checkedAtMs: number;
  dataVersion: number | string | null;
  activePolicyCount: number;
}

function balanceKey(
  scopeKey: string,
  metric: QuotaMetric,
  windowBucketKey: string,
  resetGeneration: number,
): string {
  return `${scopeKey}|${metric}|${windowBucketKey}|gen:${resetGeneration}`;
}

function thresholdKey(
  policyId: string,
  scopeKey: string,
  windowBucketKey: string,
  resetGeneration: number,
  thresholdPct: number,
): string {
  return `${policyId}|${scopeKey}|${windowBucketKey}|gen:${resetGeneration}|pct:${thresholdPct}`;
}

function metricMatches(policy: QuotaPolicyRecord, resource: QuotaResource, metric: QuotaMetric): boolean {
  if (policy.metric !== metric) {
    return false;
  }
  // ai.cost_nano_usd is shared across llm & embeddings surfaces.
  if (metric === 'ai.cost_nano_usd') {
    return resource === 'llm' || resource === 'embeddings';
  }
  return policy.resource === resource;
}

function effectivePolicyLimitFemto(policy: QuotaPolicyRecord, nowMs: number): bigint {
  const baseLimit = parseBigIntString(policy.limitCanonical, 'limitCanonical');
  const scale = policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
  let total = baseLimit * scale;
  if (
    policy.boost &&
    (policy.boost.expiresAtMs === undefined || policy.boost.expiresAtMs > nowMs)
  ) {
    total += parseBigIntString(policy.boost.deltaCanonical, 'boost.deltaCanonical') * scale;
  }
  return total > 0n ? total : 0n;
}

function formatAmountForDetails(femto: bigint, metric: QuotaMetric): string {
  if (metric === 'ai.cost_nano_usd') {
    return floorFemtoToNano(femto).toString();
  }
  return femto.toString();
}

function formatHeldForDetails(femto: bigint, metric: QuotaMetric): string {
  if (metric === 'ai.cost_nano_usd') {
    return ceilFemtoToNano(femto).toString();
  }
  return femto.toString();
}

function computeParentHealth(
  effectiveLimitFemto: bigint,
  committedAndHeldFemto: bigint,
  availableFemto: bigint,
): ParentQuotaHealth {
  if (effectiveLimitFemto <= 0n || availableFemto <= 0n) {
    return 'exhausted';
  }
  const pct = Number((committedAndHeldFemto * 100n) / effectiveLimitFemto);
  if (pct >= 100) {
    return 'exhausted';
  }
  if (pct >= 80) {
    return 'approaching';
  }
  return 'healthy';
}

function buildAlertChannels(
  channels: readonly string[],
  alertDeliveryIdPrefix: string,
): Record<string, QuotaAlertChannelDelivery> {
  const map: Record<string, QuotaAlertChannelDelivery> = {};
  for (const ch of channels) {
    map[ch] = {
      alertDeliveryId: `${alertDeliveryIdPrefix}:${ch}`,
      status: 'pending',
      attempts: 0,
    };
  }
  return map;
}

export class QuotaGovernanceEngine {
  private readonly docs: IDocumentDatabase;
  private readonly kv?: IKVStore;
  private readonly logger: ILogger;
  private readonly now: () => number;
  private readonly meteringOutboxMode: QuotaMeteringOutboxMode;
  private readonly alertChannels: readonly string[];
  private readonly checkDataVersion?: () => number | string | Promise<number | string>;
  private readonly localPolicyCacheTtlMs: number;
  private readonly volatileKv: boolean;

  private initialized: Promise<void> | null = null;
  private policyCache: PolicyCacheEntry | null = null;
  private readonly injectedPricingCatalog?: PricingCatalogService;
  private readonly pricingCatalogs = new Map<string, PricingCatalogService>();

  constructor(options: QuotaGovernanceEngineOptions) {
    this.docs = options.docs;
    this.kv = options.kv;
    this.logger = options.logger ?? new NoOpLogger();
    this.now = options.now ?? (() => Date.now());
    this.meteringOutboxMode = options.meteringOutboxMode ?? 'disabled';
    this.alertChannels = options.alertChannels ?? DEFAULT_ALERT_CHANNELS;
    this.checkDataVersion = options.checkDataVersion;
    this.localPolicyCacheTtlMs = Math.min(
      options.localPolicyCacheTtlMs ?? DEFAULT_LOCAL_POLICY_CACHE_TTL_MS,
      DEFAULT_LOCAL_POLICY_CACHE_TTL_MS,
    );
    this.volatileKv = options.volatileKv ?? !options.kv;
    this.injectedPricingCatalog = options.pricingCatalog;
  }

  /** Return the shared or lazily cached `PricingCatalogService` for `installationId`. */
  getPricingCatalog(installationId: string): PricingCatalogService {
    if (
      this.injectedPricingCatalog &&
      this.injectedPricingCatalog.getInstallationId() === installationId
    ) {
      return this.injectedPricingCatalog;
    }
    let catalog = this.pricingCatalogs.get(installationId);
    if (!catalog) {
      catalog = new PricingCatalogService({
        docs: this.docs,
        installationId,
        now: this.now,
      });
      this.pricingCatalogs.set(installationId, catalog);
    }
    return catalog;
  }

  /** Ensure all ADR-0076 collections and unique indexes exist. */
  async ensureCollections(): Promise<void> {
    if (!this.initialized) {
      const pending = (async () => {
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.policies, {
          indexes: [
            { path: 'policyId', unique: true },
            { path: ['scopeKey', 'metric'] },
            { path: ['tenantId', 'metric'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.policyRevisions, {
          indexes: [{ path: 'revisionKey', unique: true }],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.balances, {
          indexes: [
            { path: 'balanceId', unique: true },
            { path: ['scopeKey', 'metric', 'windowBucketKey', 'resetGeneration'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.reservations, {
          indexes: [
            { path: 'reservationId', unique: true },
            { path: ['state', 'leaseExpiresAtMs'] },
            { path: 'operationId' },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.usageReceipts, {
          indexes: [
            { path: 'receiptId', unique: true },
            { path: 'reservationId' },
            { path: 'operationId' },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.ledgerEvents, {
          indexes: [
            { path: 'eventId', unique: true },
            { path: 'monotonicSeq' },
            { path: ['scopeKey', 'windowBucketKey', 'resetGeneration'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.windowSnapshots, {
          indexes: [{ path: 'snapshotId', unique: true }],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.thresholdStates, {
          indexes: [{ path: 'thresholdStateKey', unique: true }],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.alertOutbox, {
          indexes: [
            { path: 'alertId', unique: true },
            { path: ['tenantId', 'occurredAtMs'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.storageIntents, {
          indexes: [
            { path: 'intentId', unique: true },
            { path: ['srcPhysical', 'phase'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.storageLocks, {
          indexes: [{ path: 'lockKey', unique: true }],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.meteringOutbox, {
          indexes: [
            { path: 'outboxId', unique: true },
            { path: ['status', 'ingestSeq'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.incidents, {
          indexes: [
            { path: 'incidentId', unique: true },
            { path: ['tenantId', 'kind'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.boostRequests, {
          indexes: [
            { path: 'requestId', unique: true },
            { path: ['projectId', 'status'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.gaugeObjects, {
          indexes: [
            { path: 'gaugeObjectId', unique: true },
            { path: ['installationId', 'tenantId', 'projectId', 'resource', 'metric'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.pricingCatalog, {
          indexes: [
            { path: ['installationId', 'canonicalKey', 'kind'], unique: true },
            { path: ['installationId', 'resource'] },
          ],
        });
        await this.docs.ensureCollection(QUOTA_COLLECTIONS.unpricedObservations, {
          indexes: [
            { path: ['installationId', 'tenantId', 'canonicalKey'], unique: true },
            { path: ['installationId', 'tenantId', 'lastSeenAtMs'] },
          ],
        });
        await this.docs.ensureCollection(PLATFORM_AUDIT_COLLECTION);
      })();
      this.initialized = pending;
      void pending.catch(() => {
        if (this.initialized === pending) {
          this.initialized = null;
        }
      });
    }
    await this.initialized;
  }

  /** Explicitly invalidate the local zero-policy fast-path cache. */
  invalidatePolicyCache(): void {
    this.policyCache = null;
  }

  private async isLocalFastPathHit(billing: BillingContext, nowMs: number): Promise<boolean> {
    if (billing.mode !== 'local') {
      return false;
    }
    if (!this.policyCache) {
      return false;
    }
    if (nowMs - this.policyCache.checkedAtMs > this.localPolicyCacheTtlMs) {
      return false;
    }
    if (this.checkDataVersion) {
      const currentVersion = await this.checkDataVersion();
      if (currentVersion !== this.policyCache.dataVersion) {
        this.policyCache = null;
        return false;
      }
    }
    return this.policyCache.activePolicyCount === 0;
  }

  private async updatePolicyCache(activePolicyCount: number, nowMs: number): Promise<void> {
    const dataVersion = this.checkDataVersion ? await this.checkDataVersion() : null;
    this.policyCache = {
      checkedAtMs: nowMs,
      dataVersion,
      activePolicyCount,
    };
  }

  private async nextSequence(tx: IDocumentTransaction, key: string, nowMs: number): Promise<number> {
    const existing = (await tx.find<QuotaPolicyRevisionRecord>(QUOTA_COLLECTIONS.policyRevisions, {
      revisionKey: key,
    }))[0] ?? null;
    if (!existing) {
      await tx.insertOne<QuotaPolicyRevisionRecord>(QUOTA_COLLECTIONS.policyRevisions, {
        revisionKey: key,
        policyRevision: 1,
        updatedAtMs: nowMs,
      });
      return 1;
    }
    const next = existing.policyRevision + 1;
    await tx.updateById<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      existing.id,
      { $set: { policyRevision: next, updatedAtMs: nowMs } },
    );
    return next;
  }

  private async getRevision(tx: IDocumentTransaction, revisionKey: string): Promise<number> {
    const rows = await tx.find<QuotaPolicyRevisionRecord>(QUOTA_COLLECTIONS.policyRevisions, {
      revisionKey,
    });
    return rows[0]?.policyRevision ?? 0;
  }

  private async bumpRevision(
    tx: IDocumentTransaction,
    revisionKey: string,
    nowMs: number,
  ): Promise<number> {
    const rows = await tx.find<QuotaPolicyRevisionRecord>(QUOTA_COLLECTIONS.policyRevisions, {
      revisionKey,
    });
    const existing = rows[0];
    if (!existing) {
      await tx.insertOne<QuotaPolicyRevisionRecord>(QUOTA_COLLECTIONS.policyRevisions, {
        revisionKey,
        policyRevision: 1,
        updatedAtMs: nowMs,
      });
      return 1;
    }
    const next = existing.policyRevision + 1;
    await tx.updateById<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      existing.id,
      { $set: { policyRevision: next, updatedAtMs: nowMs } },
    );
    return next;
  }

  private async appendLedgerEvent(
    tx: IDocumentTransaction,
    event: Omit<QuotaLedgerEventRecord, 'id' | 'createdAt' | 'updatedAt' | 'eventId' | 'monotonicSeq'>,
  ): Promise<QuotaLedgerEventRecord> {
    const monotonicSeq = await this.nextSequence(tx, LEDGER_SEQ_KEY, event.occurredAtMs);
    return tx.insertOne<QuotaLedgerEventRecord>(QUOTA_COLLECTIONS.ledgerEvents, {
      ...event,
      eventId: randomUUID(),
      monotonicSeq,
    });
  }

  private async getOrCreateActiveBalance(
    tx: IDocumentTransaction,
    policy: QuotaPolicyRecord,
    windowBucketKey: string,
    effectiveCoord?: {
      scopeType: QuotaScopeType;
      scopeId: string;
      scopeKey: string;
      projectId?: string;
    },
  ): Promise<QuotaBalanceRecord> {
    const scopeType = effectiveCoord?.scopeType ?? policy.scopeType;
    const scopeId = effectiveCoord?.scopeId ?? policy.scopeId;
    const scopeKey = effectiveCoord?.scopeKey ?? policy.scopeKey;
    const projectId = effectiveCoord?.projectId ?? policy.projectId;
    const matches = await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
      scopeKey,
      metric: policy.metric,
      windowBucketKey,
    });
    if (matches.length > 0) {
      let latest = matches[0]!;
      for (const row of matches) {
        if (row.resetGeneration > latest.resetGeneration) {
          latest = row;
        }
      }
      return latest;
    }
    const resetGeneration = 0;
    const balanceId = balanceKey(scopeKey, policy.metric, windowBucketKey, resetGeneration);
    return tx.insertOne<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
      balanceId,
      installationId: policy.installationId,
      tenantId: policy.tenantId,
      projectId,
      scopeType,
      scopeId,
      scopeKey,
      resource: policy.resource,
      metric: policy.metric,
      windowBucketKey,
      resetGeneration,
      settledNano: '0',
      heldFemto: '0',
      providerMismatchDebtFemto: '0',
      fractionalCarryFemto: '0',
      monotonicSeq: 0,
      revision: 0,
    });
  }

  private matchPoliciesForChain(
    nonArchived: QuotaPolicyRecord[],
    billing: BillingContext,
    actorScopeType?: 'user' | 'automation' | 'app',
  ): MatchedPolicy[] {
    if (nonArchived.length === 0) {
      return [];
    }

    const byScopeKey = new Map<string, QuotaPolicyRecord>();
    for (const p of nonArchived) {
      byScopeKey.set(p.scopeKey, p);
    }

    const chain = buildHierarchyChain(billing, actorScopeType);
    const isOrgWide = billing.projectId === '_platform' || billing.projectId === '_org';
    const resolved: MatchedPolicy[] = [];
    const seenPolicyIds = new Set<string>();

    const push = (
      policy: QuotaPolicyRecord | undefined,
      effectiveScopeType: QuotaScopeType,
      effectiveScopeId: string,
      effectiveScopeKey: string,
      effectiveProjectId: string,
    ) => {
      if (policy && !seenPolicyIds.has(policy.policyId)) {
        seenPolicyIds.add(policy.policyId);
        resolved.push({
          policy,
          effectiveScopeType,
          effectiveScopeId,
          effectiveScopeKey,
          effectiveProjectId,
        });
      }
    };

    for (const coord of chain) {
      if (coord.scopeType === 'user' || coord.scopeType === 'app' || coord.scopeType === 'automation') {
        if (!isOrgWide) {
          const direct = byScopeKey.get(coord.scopeKey);
          if (direct) {
            push(
              direct,
              direct.scopeType,
              direct.scopeId,
              direct.scopeKey,
              direct.projectId,
            );
          } else if (coord.scopeType === 'user') {
            const defaultKey = buildScopeKey({
              installationId: billing.installationId,
              tenantId: billing.tenantId,
              projectId: billing.projectId,
              scopeType: 'user_default',
              scopeId: '_default',
            });
            push(
              byScopeKey.get(defaultKey),
              'user',
              coord.scopeId,
              coord.scopeKey,
              coord.projectId,
            );
          }

          const orgActorNorm = normalizeScopeCoordinate({
            installationId: billing.installationId,
            tenantId: billing.tenantId,
            projectId: '_org',
            scopeType: coord.scopeType,
            scopeId: coord.scopeId,
          });
          const orgActorKey = buildScopeKey(orgActorNorm);
          const directOrgActor = byScopeKey.get(orgActorKey);
          if (directOrgActor) {
            push(
              directOrgActor,
              directOrgActor.scopeType,
              directOrgActor.scopeId,
              directOrgActor.scopeKey,
              directOrgActor.projectId,
            );
          } else if (coord.scopeType === 'user') {
            const orgUserDefaultKey = buildScopeKey({
              installationId: billing.installationId,
              tenantId: billing.tenantId,
              projectId: '_org',
              scopeType: 'user_default',
              scopeId: '_default',
            });
            push(
              byScopeKey.get(orgUserDefaultKey),
              'user',
              orgActorNorm.scopeId,
              orgActorKey,
              '_org',
            );
          }
        } else {
          const direct = byScopeKey.get(coord.scopeKey);
          if (direct) {
            push(
              direct,
              direct.scopeType,
              direct.scopeId,
              direct.scopeKey,
              direct.projectId,
            );
          } else if (coord.scopeType === 'user') {
            const orgUserDefaultKey = buildScopeKey({
              installationId: billing.installationId,
              tenantId: billing.tenantId,
              projectId: '_org',
              scopeType: 'user_default',
              scopeId: '_default',
            });
            push(
              byScopeKey.get(orgUserDefaultKey),
              'user',
              coord.scopeId,
              coord.scopeKey,
              '_org',
            );
          }
        }
        continue;
      }

      const direct = byScopeKey.get(coord.scopeKey);
      if (direct) {
        push(
          direct,
          direct.scopeType,
          direct.scopeId,
          direct.scopeKey,
          direct.projectId,
        );
        continue;
      }
      // Fallback to default policies, keyed on the concrete project coordinate.
      if (coord.scopeType === 'project' && !isOrgWide) {
        const defaultKey = buildScopeKey({
          installationId: billing.installationId,
          tenantId: billing.tenantId,
          projectId: '_org',
          scopeType: 'project_default',
          scopeId: '_default',
        });
        push(
          byScopeKey.get(defaultKey),
          'project',
          coord.scopeId,
          coord.scopeKey,
          coord.projectId,
        );
      }
    }

    return resolved;
  }

  private async resolveMatchingPolicies(
    tx: IDocumentTransaction,
    billing: BillingContext,
    resource: QuotaResource,
    metric: QuotaMetric,
    actorScopeType?: 'user' | 'automation' | 'app',
  ): Promise<MatchedPolicy[]> {
    const active = await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
      installationId: billing.installationId,
      metric,
    });
    const nonArchived = active.filter(
      (p) => p.archivedAtMs === undefined && metricMatches(p, resource, metric),
    );
    return this.matchPoliciesForChain(nonArchived, billing, actorScopeType);
  }

  /**
   * Create or update a policy row inside a single transaction and bump the
   * owning authority's monotonic revision (`inst:` or `ten:`).
   */
  async upsertPolicy(input: UpsertPolicyInput): Promise<QuotaPolicyRecord> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();
    const norm = normalizeScopeCoordinate({
      installationId: input.installationId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
    });
    const scopeKey = buildScopeKey(norm);

    // Validate limit is a non-negative integer string.
    const limit = parseBigIntString(input.limitCanonical, 'limitCanonical');
    if (limit < 0n) {
      throw new RangeError('limitCanonical must be non-negative');
    }

    const unpricedModelPolicy = input.unpricedModelPolicy ?? 'deny';
    if (
      input.mode === 'hard' &&
      unpricedModelPolicy === 'configured_max_rate' &&
      !input.maxFallbackRatePer1MUsd
    ) {
      throw new RangeError(
        'maxFallbackRatePer1MUsd is required when unpricedModelPolicy is configured_max_rate',
      );
    }

    const result = await this.docs.transaction(async (tx) => {
      const existingRows = await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
        scopeKey,
        metric: input.metric,
      });
      const existing = existingRows.find((r) => r.archivedAtMs === undefined);
      const revKey =
        norm.scopeType === 'installation'
          ? `inst:${norm.installationId}`
          : `ten:${norm.tenantId}`;
      const policyRevision = await this.bumpRevision(tx, revKey, nowMs);

      if (existing) {
        const shouldClearBoost =
          existing.boost !== undefined &&
          (existing.window !== input.window || existing.limitCanonical !== input.limitCanonical);
        const updated = await tx.updateById<QuotaPolicyRecord>(
          QUOTA_COLLECTIONS.policies,
          existing.id,
          {
            $set: {
              resource: input.resource,
              window: input.window,
              mode: input.mode,
              limitCanonical: input.limitCanonical,
              thresholdsPct: [...(input.thresholdsPct ?? existing.thresholdsPct)],
              unpricedModelPolicy,
              ...(input.maxFallbackRatePer1MUsd !== undefined
                ? { maxFallbackRatePer1MUsd: input.maxFallbackRatePer1MUsd }
                : {}),
              revision: policyRevision,
            },
            ...(shouldClearBoost ? { $unset: { boost: 1 } } : {}),
          },
        );
        return updated!;
      }

      const policyId = input.policyId ?? randomUUID();
      return tx.insertOne<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
        policyId,
        installationId: norm.installationId,
        tenantId: norm.tenantId,
        projectId: norm.projectId,
        scopeType: norm.scopeType,
        scopeId: norm.scopeId,
        scopeKey,
        resource: input.resource,
        metric: input.metric,
        window: input.window,
        mode: input.mode,
        limitCanonical: input.limitCanonical,
        thresholdsPct: [...(input.thresholdsPct ?? [80, 100])],
        unpricedModelPolicy,
        ...(input.maxFallbackRatePer1MUsd !== undefined
          ? { maxFallbackRatePer1MUsd: input.maxFallbackRatePer1MUsd }
          : {}),
        revision: policyRevision,
      });
    });

    this.invalidatePolicyCache();
    return result;
  }

  /**
   * `tx1`: Atomic admission and hold reservation.
   *
   * - Validates composite `effectivePolicyRevision` (`${instRev}:${tenantRev}`).
   * - Checks exact `femto_usd` availability including `fractionalCarryFemto`,
   *   `heldFemto`, and `providerMismatchDebtFemto`.
   * - Rejects `mode: 'hard'` when `availableFemto < requestedHoldFemto` with
   *   ZERO receipt/event/reservation writes.
   * - Allows `mode: 'warn'` non-blockingly while tracking `heldFemto` in flight.
   * - Enforces `unpricedModelPolicy: 'deny'` default on ALL `hard` policies.
   */
  async admitAndReserve(input: AdmitAndReserveInput): Promise<AdmitAndReserveResult> {
    if (input.requestedHoldFemto < 0n) {
      throw new RangeError('requestedHoldFemto must be non-negative');
    }
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();

    if (await this.isLocalFastPathHit(input.billing, nowMs)) {
      return {
        admitted: true,
        fastPath: true,
        reservation: null,
        effectivePolicyRevision: '0:0',
        warnings: [],
      };
    }

    const recordUnpricedIfApplicable = async (
      outcome: 'denied_unpriced' | 'allowed_unpriced' | 'fallback_used',
    ): Promise<void> => {
      if (
        input.isPriced !== false ||
        input.metric !== 'ai.cost_nano_usd' ||
        (input.resource !== 'llm' && input.resource !== 'embeddings') ||
        !input.model?.trim()
      ) {
        return;
      }
      await this.getPricingCatalog(input.billing.installationId)
        .recordUnpricedObservation({
          tenantId: input.billing.tenantId,
          resource: input.resource,
          providerKey: input.provider,
          model: input.model,
          outcome,
        })
        .catch(() => {});
    };

    let txResult;
    try {
      txResult = await this.docs.transaction(async (tx) => {
      const instRev = await this.getRevision(tx, `inst:${input.billing.installationId}`);
      const tenRev = await this.getRevision(tx, `ten:${input.billing.tenantId}`);
      const effectivePolicyRevision = `${instRev}:${tenRev}`;

      // Revision-validated pricing admission (ADR-0076 Rev 11, P0.3):
      // Verify the supplied snapshot revision inside tx1 so a stale `$0` free
      // snapshot can never admit after an operator commits a paid tariff.
      if (input.pricingDecision) {
        const currentPricingRev = await this.getRevision(
          tx,
          pricingRevisionKey(input.billing.installationId),
        );
        if (
          currentPricingRev > 0 &&
          String(currentPricingRev) !== input.pricingDecision.catalogRevision
        ) {
          throwPricingRevisionConflict(
            input.pricingDecision.catalogRevision,
            String(currentPricingRev),
          );
        }
      }

      const matchedPolicies = await this.resolveMatchingPolicies(
        tx,
        input.billing,
        input.resource,
        input.metric,
        input.actorScopeType,
      );

      if (matchedPolicies.length === 0) {
        const allActiveCount = input.billing.mode === 'local'
          ? (
              await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
                installationId: input.billing.installationId,
              })
            ).filter((p) => p.archivedAtMs === undefined).length
          : 1;
        return {
          kind: 'no_policies' as const,
          effectivePolicyRevision,
          allActiveCount,
        };
      }

      const loadedMatched = [] as Array<{
        matched: (typeof matchedPolicies)[number];
        windowBucketKey: string;
        balance: QuotaBalanceRecord;
        settledNano: bigint;
        carryFemto: bigint;
        heldFemto: bigint;
        debtFemto: bigint;
        limitFemto: bigint;
        committedAndHeldFemto: bigint;
        availableFemto: bigint;
      }>;

      for (const matched of matchedPolicies) {
        const {
          policy,
          effectiveScopeType,
          effectiveScopeId,
          effectiveScopeKey,
          effectiveProjectId,
        } = matched;
        const windowBucketKey = buildUtcWindowBucketKey(
          policy.window,
          nowMs,
          input.billing.executionId,
        );
        const balance = await this.getOrCreateActiveBalance(tx, policy, windowBucketKey, {
          scopeType: effectiveScopeType,
          scopeId: effectiveScopeId,
          scopeKey: effectiveScopeKey,
          projectId: effectiveProjectId,
        });
        const settledNano = parseBigIntString(balance.settledNano, 'settledNano');
        const carryFemto = parseBigIntString(balance.fractionalCarryFemto, 'fractionalCarryFemto');
        const heldFemto = parseBigIntString(balance.heldFemto, 'heldFemto');
        const debtFemto = parseBigIntString(
          balance.providerMismatchDebtFemto,
          'providerMismatchDebtFemto',
        );
        const scale = policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
        const limitFemto = effectivePolicyLimitFemto(policy, nowMs);
        const committedAndHeldFemto =
          settledNano * scale + carryFemto + heldFemto + debtFemto;
        const availableFemto =
          limitFemto > committedAndHeldFemto ? limitFemto - committedAndHeldFemto : 0n;
        loadedMatched.push({
          matched,
          windowBucketKey,
          balance,
          settledNano,
          carryFemto,
          heldFemto,
          debtFemto,
          limitFemto,
          committedAndHeldFemto,
          availableFemto,
        });
      }

      // For unpriced models, check already-exhausted hard policies before
      // unpriced-model enforcement: when availableFemto === 0n (e.g. $0 freeze
      // or 100% spent budget), no positive-cost request can succeed regardless
      // of model pricing rate. For priced requests, preserve exact matched-policy
      // precedence (user -> project -> tenant -> installation) in the main loop.
      if (input.isPriced === false) {
        for (const entry of loadedMatched) {
          const { matched, settledNano, carryFemto, heldFemto, limitFemto, committedAndHeldFemto, availableFemto } = entry;
          const { policy, effectiveScopeType, effectiveScopeId } = matched;
          if (policy.mode === 'hard' && availableFemto === 0n) {
            const isOwnScope = isOwnQuotaScope(effectiveScopeType, effectiveScopeId);
            const resetsAt = getNextUtcResetIso(policy.window, nowMs);
            const parentHealth = computeParentHealth(
              limitFemto,
              committedAndHeldFemto,
              availableFemto,
            );
            const rawDetails = {
              scopeType: effectiveScopeType,
              scopeId: effectiveScopeId,
              resource: input.resource,
              metric: input.metric,
              window: policy.window,
              effectiveLimit: formatAmountForDetails(limitFemto, input.metric),
              settled: formatAmountForDetails(
                settledNano * (policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n) + carryFemto,
                input.metric,
              ),
              held: formatHeldForDetails(heldFemto, input.metric),
              available: formatAmountForDetails(availableFemto, input.metric),
              resetsAt,
              parentHealth,
              retryable: false as const,
              recoveryActions: ['wait_for_reset', 'request_boost', 'reduce_request_size'],
            };
            throw new ErrorEnvelopeError(
              createQuotaExceededEnvelope(redactQuotaDetailsForCaller(rawDetails, isOwnScope)),
            );
          }
        }
      }

      // Unpriced model enforcement: fail closed on ALL hard policies unless opted into configured_max_rate.
      let effectiveHoldFemto = input.requestedHoldFemto;
      let strictestFallbackRateFemtoPerToken: bigint | undefined;
      if (input.isPriced === false) {
        for (const matched of matchedPolicies) {
          const policy = matched.policy;
          if (policy.mode !== 'hard') {
            continue;
          }
          if (
            policy.unpricedModelPolicy !== 'configured_max_rate' ||
            !policy.maxFallbackRatePer1MUsd
          ) {
            throw new ErrorEnvelopeError(
              createErrorEnvelope('KB_QUOTA_UNPRICED_MODEL', {
                details: {
                  model: input.model ?? 'unknown',
                  ...(input.provider ? { provider: input.provider } : {}),
                },
              }),
            );
          }
          const rateFemtoPerToken = ratePer1MToFemtoPerToken(
            policy.maxFallbackRatePer1MUsd,
          );
          // Conservative (strictest) hold across matching hard policies uses the highest fallback rate.
          if (
            strictestFallbackRateFemtoPerToken === undefined ||
            rateFemtoPerToken > strictestFallbackRateFemtoPerToken
          ) {
            strictestFallbackRateFemtoPerToken = rateFemtoPerToken;
          }
        }
        if (
          effectiveHoldFemto === 0n &&
          strictestFallbackRateFemtoPerToken !== undefined &&
          input.fallbackHoldTokens !== undefined
        ) {
          const holdTokens = BigInt(input.fallbackHoldTokens);
          if (holdTokens > 0n) {
            effectiveHoldFemto = holdTokens * strictestFallbackRateFemtoPerToken;
          }
        }
      }

      const allocations: QuotaReservationAllocation[] = [];
      const balanceUpdates: Array<{
        balance: QuotaBalanceRecord;
        newHeldFemto: bigint;
      }> = [];
      const warnings: AdmitAndReserveResult['warnings'] = [];

      for (const entry of loadedMatched) {
        const {
          matched,
          windowBucketKey,
          balance,
          settledNano,
          carryFemto,
          heldFemto,
          limitFemto,
          committedAndHeldFemto,
          availableFemto,
        } = entry;
        const {
          policy,
          effectiveScopeType,
          effectiveScopeId,
          effectiveScopeKey,
        } = matched;

        if (policy.mode === 'hard' && availableFemto < effectiveHoldFemto) {
          const isOwnScope = isOwnQuotaScope(effectiveScopeType, effectiveScopeId);
          const resetsAt = getNextUtcResetIso(policy.window, nowMs);
          const parentHealth = computeParentHealth(
            limitFemto,
            committedAndHeldFemto,
            availableFemto,
          );
          const rawDetails = {
            scopeType: effectiveScopeType,
            scopeId: effectiveScopeId,
            resource: input.resource,
            metric: input.metric,
            window: policy.window,
            effectiveLimit: formatAmountForDetails(limitFemto, input.metric),
            settled: formatAmountForDetails(
              settledNano * (policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n) + carryFemto,
              input.metric,
            ),
            held: formatHeldForDetails(heldFemto, input.metric),
            available: formatAmountForDetails(availableFemto, input.metric),
            resetsAt,
            parentHealth,
            retryable: false as const,
            recoveryActions: ['wait_for_reset', 'request_boost', 'reduce_request_size'],
          };
          throw new ErrorEnvelopeError(
            createQuotaExceededEnvelope(redactQuotaDetailsForCaller(rawDetails, isOwnScope)),
          );
        }

        if (policy.mode === 'warn' && availableFemto < effectiveHoldFemto) {
          warnings.push({
            policyId: policy.policyId,
            scopeType: effectiveScopeType,
            scopeKey: effectiveScopeKey,
            metric: policy.metric,
            policyOverageFemto: effectiveHoldFemto - availableFemto,
          });
        }

        allocations.push({
          balanceId: balance.balanceId,
          policyId: policy.policyId,
          scopeType: effectiveScopeType,
          scopeId: effectiveScopeId,
          scopeKey: effectiveScopeKey,
          window: policy.window,
          windowBucketKey,
          resetGeneration: balance.resetGeneration,
          mode: policy.mode,
          effectiveLimitFemto: limitFemto.toString(),
          thresholdsPct: [...policy.thresholdsPct],
          heldFemto: effectiveHoldFemto.toString(),
        });
        balanceUpdates.push({
          balance,
          newHeldFemto: heldFemto + effectiveHoldFemto,
        });
      }

      const reservationId = randomUUID();
      const reservation = await tx.insertOne<QuotaReservationRecord>(
        QUOTA_COLLECTIONS.reservations,
        {
          reservationId,
          operationId: input.billing.operationId,
          installationId: input.billing.installationId,
          tenantId: input.billing.tenantId,
          projectId: input.billing.projectId,
          subjectKind: input.billing.subjectKind,
          subjectId: input.billing.subjectId,
          resource: input.resource,
          metric: input.metric,
          state: 'reserved',
          ownerEpoch: 0,
          activeAttemptEpoch: 0,
          leaseExpiresAtMs: nowMs + (input.leaseMs ?? DEFAULT_RESERVATION_LEASE_MS),
          pricingRevision: input.pricingDecision?.catalogRevision ?? input.pricingRevision,
          effectivePolicyRevision,
          ...(input.pricingDecision ? { pricingDecision: input.pricingDecision } : {}),
          requestedHoldFemto: effectiveHoldFemto.toString(),
          ...(strictestFallbackRateFemtoPerToken !== undefined
            ? { fallbackFemtoPerToken: strictestFallbackRateFemtoPerToken.toString() }
            : {}),
          allocations,
        },
      );

      for (const upd of balanceUpdates) {
        const event = await this.appendLedgerEvent(tx, {
          type: 'reserve',
          installationId: input.billing.installationId,
          tenantId: input.billing.tenantId,
          projectId: input.billing.projectId,
          scopeKey: upd.balance.scopeKey,
          resource: input.resource,
          metric: input.metric,
          windowBucketKey: upd.balance.windowBucketKey,
          resetGeneration: upd.balance.resetGeneration,
          reservationId,
          amountFemto: effectiveHoldFemto.toString(),
          actorId: input.billing.subjectId,
          occurredAtMs: nowMs,
        });
        await tx.updateById<QuotaBalanceRecord>(
          QUOTA_COLLECTIONS.balances,
          upd.balance.id,
          {
            $set: {
              heldFemto: upd.newHeldFemto.toString(),
              monotonicSeq: event.monotonicSeq,
              revision: (upd.balance.revision ?? 0) + 1,
            },
          },
        );
      }

      return {
        kind: 'reserved' as const,
        reservation,
        effectivePolicyRevision,
        ...(strictestFallbackRateFemtoPerToken !== undefined
          ? { fallbackFemtoPerToken: strictestFallbackRateFemtoPerToken }
          : {}),
        warnings,
      };
      });
    } catch (err) {
      if (err instanceof ErrorEnvelopeError && err.envelope.code === 'KB_QUOTA_UNPRICED_MODEL') {
        await recordUnpricedIfApplicable('denied_unpriced');
      }
      throw err;
    }

    if (txResult.kind === 'no_policies') {
      if (input.billing.mode === 'local') {
        await this.updatePolicyCache(txResult.allActiveCount, nowMs);
      }
      return {
        admitted: true,
        fastPath: false,
        reservation: null,
        effectivePolicyRevision: txResult.effectivePolicyRevision,
        warnings: [],
      };
    }

    if (input.isPriced === false && input.metric === 'ai.cost_nano_usd') {
      await recordUnpricedIfApplicable(
        txResult.fallbackFemtoPerToken !== undefined ? 'fallback_used' : 'allowed_unpriced',
      );
    }

    return {
      admitted: true,
      fastPath: false,
      reservation: txResult.reservation,
      effectivePolicyRevision: txResult.effectivePolicyRevision,
      ...(txResult.fallbackFemtoPerToken !== undefined
        ? { fallbackFemtoPerToken: txResult.fallbackFemtoPerToken }
        : {}),
      warnings: txResult.warnings,
    };
  }

  /**
   * `tx_dispatch`: Pre-I/O dispatch fence executed inside the acquired broker
   * permit strictly before opening any potentially billable provider socket.
   *
   * - Re-verifies active credential via optional `verifyActiveCredential()` callback.
   * - Checks lease validity (`nowMs < leaseExpiresAtMs`).
   * - CAS `reserved -> dispatched` (`ownerEpoch++`, `activeAttemptEpoch = 1`),
   *   or bumps `activeAttemptEpoch++` on an authorized retry.
   * - On failure/revocation, transitions `reserved -> released` (releasing hold)
   *   and throws 401/403 with 0 upstream liability.
   */
  async authorizeDispatchAttempt(
    input: AuthorizeDispatchAttemptInput,
  ): Promise<QuotaReservationRecord> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();

    const credCheck = input.verifyActiveCredential
      ? await input.verifyActiveCredential()
      : { ok: true as const };

    if (!credCheck.ok) {
      const status = credCheck.status ?? 403;
      const reason = credCheck.reason ?? 'credential_revoked_or_expired';
      await this.docs.transaction(async (tx) => {
        const rows = await tx.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
          reservationId: input.reservationId,
        });
        const res = rows[0];
        if (res && res.state === 'reserved') {
          await this.releaseReservationInTx(tx, res, reason, nowMs);
        }
      });
      throw new ErrorEnvelopeError(
        status === 401
          ? createErrorEnvelope('KB_AUTH_REQUIRED', {
              details: { gatewayUrl: 'local', reason },
              message: `Credential check failed before upstream dispatch: ${reason}.`,
            })
          : createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'adapter:dispatch', requestStage: 'dispatch' },
              message: `Dispatch aborted by authorization fence: ${reason}.`,
            }),
      );
    }

    const txOutcome = await this.docs.transaction(async (tx) => {
      const expectedState = input.isRetry ? 'dispatched' : 'reserved';
      const rows = await tx.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
        reservationId: input.reservationId,
      });
      const res = rows[0];
      if (!res) {
        return {
          ok: false as const,
          error: new ErrorEnvelopeError(
            createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'adapter:dispatch' },
              message: `Reservation ${input.reservationId} not found.`,
            }),
          ),
        };
      }

      if (res.state !== expectedState || res.ownerEpoch !== input.expectedOwnerEpoch) {
        if (res.state === 'reserved') {
          await this.releaseReservationInTx(tx, res, 'dispatch_cas_mismatch', nowMs);
        }
        return {
          ok: false as const,
          error: new ErrorEnvelopeError(
            createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'adapter:dispatch', requestStage: 'dispatch' },
              message: 'Reservation state or ownerEpoch mismatch during dispatch fence.',
            }),
          ),
        };
      }

      if (
        input.expectedAttemptEpoch !== undefined &&
        res.activeAttemptEpoch !== input.expectedAttemptEpoch
      ) {
        return {
          ok: false as const,
          error: new ErrorEnvelopeError(
            createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'adapter:dispatch', requestStage: 'dispatch' },
              message: 'Reservation activeAttemptEpoch mismatch during dispatch fence.',
            }),
          ),
        };
      }

      if (nowMs >= res.leaseExpiresAtMs) {
        if (res.state === 'reserved') {
          await this.releaseReservationInTx(tx, res, 'lease_expired_before_dispatch', nowMs);
        }
        return {
          ok: false as const,
          error: new ErrorEnvelopeError(
            createErrorEnvelope('KB_AUTH_REQUIRED', {
              details: { gatewayUrl: 'local', reason: 'reservation_lease_expired' },
              message: 'Quota reservation lease expired before upstream dispatch.',
            }),
          ),
        };
      }

      const nextOwnerEpoch = res.ownerEpoch + 1;
      const nextAttemptEpoch = res.activeAttemptEpoch + 1;
      const updated = await tx.updateOne<QuotaReservationRecord>(
        QUOTA_COLLECTIONS.reservations,
        {
          reservationId: res.reservationId,
          state: expectedState,
          ownerEpoch: res.ownerEpoch,
          activeAttemptEpoch: res.activeAttemptEpoch,
        },
        {
          $set: {
            state: 'dispatched',
            ownerEpoch: nextOwnerEpoch,
            activeAttemptEpoch: nextAttemptEpoch,
          },
        },
      );
      if (!updated) {
        return {
          ok: false as const,
          error: new ErrorEnvelopeError(
            createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'adapter:dispatch', requestStage: 'dispatch' },
              message: 'Lost dispatch CAS race.',
            }),
          ),
        };
      }

      for (const alloc of res.allocations) {
        await this.appendLedgerEvent(tx, {
          type: 'dispatch',
          installationId: res.installationId,
          tenantId: res.tenantId,
          projectId: res.projectId,
          scopeKey: alloc.scopeKey,
          resource: res.resource,
          metric: res.metric,
          windowBucketKey: alloc.windowBucketKey,
          resetGeneration: alloc.resetGeneration,
          reservationId: res.reservationId,
          amountFemto: alloc.heldFemto,
          actorId: res.subjectId,
          occurredAtMs: nowMs,
        });
      }

      return { ok: true as const, reservation: updated };
    });

    if (!txOutcome.ok) {
      throw txOutcome.error;
    }
    return txOutcome.reservation;
  }

  private async releaseReservationInTx(
    tx: IDocumentTransaction,
    res: QuotaReservationRecord,
    reason: string,
    nowMs: number,
    targetState: 'released' | 'expired_unstarted' = 'released',
  ): Promise<QuotaReservationRecord> {
    const updated = await tx.updateOne<QuotaReservationRecord>(
      QUOTA_COLLECTIONS.reservations,
      {
        reservationId: res.reservationId,
        state: res.state,
        ownerEpoch: res.ownerEpoch,
      },
      {
        $set: {
          state: targetState,
          ownerEpoch: res.ownerEpoch + 1,
          releasedAtMs: nowMs,
          releaseReason: reason,
        },
      },
    );
    if (!updated) {
      throw new Error(`Failed CAS transition ${res.state} -> ${targetState} for ${res.reservationId}`);
    }

    const eventType: QuotaLedgerEventType =
      targetState === 'expired_unstarted' ? 'expire_unstarted' : 'release';
    for (const alloc of res.allocations) {
      const balances = await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
        balanceId: alloc.balanceId,
      });
      const balance = balances[0];
      if (!balance) {
        continue;
      }
      const held = parseBigIntString(balance.heldFemto, 'heldFemto');
      const releaseAmt = parseBigIntString(alloc.heldFemto, 'alloc.heldFemto');
      const nextHeld = held - releaseAmt;
      if (nextHeld < 0n) {
        throw new Error(`Balance heldFemto underflow on ${balance.balanceId}`);
      }
      const event = await this.appendLedgerEvent(tx, {
        type: eventType,
        installationId: res.installationId,
        tenantId: res.tenantId,
        projectId: res.projectId,
        scopeKey: alloc.scopeKey,
        resource: res.resource,
        metric: res.metric,
        windowBucketKey: alloc.windowBucketKey,
        resetGeneration: alloc.resetGeneration,
        reservationId: res.reservationId,
        amountFemto: (-releaseAmt).toString(),
        reason,
        actorId: res.subjectId,
        occurredAtMs: nowMs,
      });
      await tx.updateById<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, balance.id, {
        $set: {
          heldFemto: nextHeld.toString(),
          monotonicSeq: event.monotonicSeq,
          revision: (balance.revision ?? 0) + 1,
        },
      });
    }
    return updated;
  }

  private async enqueueAlert(
    tx: IDocumentTransaction,
    input: {
      eventName: QuotaAlertOutboxRecord['eventName'];
      severity: QuotaAlertOutboxRecord['severity'];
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
      deliveryKey: string;
      occurredAtMs: number;
    },
  ): Promise<QuotaAlertOutboxRecord> {
    return tx.insertOne<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, {
      alertId: randomUUID(),
      eventName: input.eventName,
      severity: input.severity,
      installationId: input.installationId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      scopeKey: input.scopeKey,
      ...(input.resource !== undefined ? { resource: input.resource } : {}),
      ...(input.metric !== undefined ? { metric: input.metric } : {}),
      ...(input.windowBucketKey !== undefined ? { windowBucketKey: input.windowBucketKey } : {}),
      ...(input.resetGeneration !== undefined ? { resetGeneration: input.resetGeneration } : {}),
      ...(input.thresholdPct !== undefined ? { thresholdPct: input.thresholdPct } : {}),
      ...(input.alertGeneration !== undefined ? { alertGeneration: input.alertGeneration } : {}),
      summary: input.summary,
      channels: buildAlertChannels(this.alertChannels, input.deliveryKey),
      occurredAtMs: input.occurredAtMs,
    });
  }

  private async evaluateThresholdsInTx(
    tx: IDocumentTransaction,
    alloc: QuotaReservationAllocation,
    balance: QuotaBalanceRecord,
    totalCommittedFemto: bigint,
    res: QuotaReservationRecord,
    nowMs: number,
  ): Promise<number> {
    // Generation isolation: never evaluate or fire stale alerts if window already advanced.
    const siblingBalances = await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
      scopeKey: alloc.scopeKey,
      metric: res.metric,
      windowBucketKey: alloc.windowBucketKey,
    });
    const latestGeneration = siblingBalances.reduce(
      (max, b) => (b.resetGeneration > max ? b.resetGeneration : max),
      balance.resetGeneration,
    );
    if (latestGeneration > alloc.resetGeneration) {
      return 0;
    }

    const effectiveLimit = parseBigIntString(alloc.effectiveLimitFemto, 'effectiveLimitFemto');
    if (effectiveLimit <= 0n) {
      return 0;
    }

    const pctUsed = Number((totalCommittedFemto * 100n) / effectiveLimit);
    let enqueued = 0;

    for (const thresholdPct of alloc.thresholdsPct) {
      const key = thresholdKey(
        alloc.policyId,
        alloc.scopeKey,
        alloc.windowBucketKey,
        alloc.resetGeneration,
        thresholdPct,
      );
      const existingRows = await tx.find<QuotaThresholdStateRecord>(
        QUOTA_COLLECTIONS.thresholdStates,
        { thresholdStateKey: key },
      );
      const existing = existingRows[0];
      const isGauge = alloc.window === 'gauge';

      if (pctUsed >= thresholdPct) {
        if (existing && existing.state === 'crossed') {
          continue;
        }
        if (
          isGauge &&
          existing &&
          existing.lastFiredAtMs > 0 &&
          nowMs - existing.lastFiredAtMs < DEFAULT_GAUGE_COOLDOWN_MS
        ) {
          continue;
        }
        const alertGeneration = (existing?.alertGeneration ?? 0) + 1;
        if (existing) {
          await tx.updateById<QuotaThresholdStateRecord>(
            QUOTA_COLLECTIONS.thresholdStates,
            existing.id,
            {
              $set: {
                state: 'crossed',
                alertGeneration,
                lastFiredAtMs: nowMs,
              },
            },
          );
        } else {
          await tx.insertOne<QuotaThresholdStateRecord>(QUOTA_COLLECTIONS.thresholdStates, {
            thresholdStateKey: key,
            policyId: alloc.policyId,
            scopeKey: alloc.scopeKey,
            windowBucketKey: alloc.windowBucketKey,
            resetGeneration: alloc.resetGeneration,
            thresholdPct,
            state: 'crossed',
            alertGeneration,
            lastFiredAtMs: nowMs,
          });
        }
        await this.enqueueAlert(tx, {
          eventName: thresholdPct >= 100 ? 'quota.exhausted' : 'quota.threshold_crossed',
          severity: thresholdPct >= 100 ? 'critical' : 'warning',
          installationId: res.installationId,
          tenantId: res.tenantId,
          projectId: res.projectId,
          scopeKey: alloc.scopeKey,
          resource: res.resource,
          metric: res.metric,
          windowBucketKey: alloc.windowBucketKey,
          resetGeneration: alloc.resetGeneration,
          thresholdPct,
          alertGeneration,
          summary: `Quota ${res.metric} crossed ${thresholdPct}% on ${alloc.scopeType}:${alloc.scopeId} (gen ${alloc.resetGeneration}).`,
          deliveryKey: `${key}:a${alertGeneration}`,
          occurredAtMs: nowMs,
        });
        enqueued += 1;
      } else if (isGauge && existing && existing.state === 'crossed') {
        // 10% gauge hysteresis before re-arming.
        if (pctUsed <= thresholdPct - DEFAULT_GAUGE_HYSTERESIS_PCT) {
          await tx.updateById<QuotaThresholdStateRecord>(
            QUOTA_COLLECTIONS.thresholdStates,
            existing.id,
            { $set: { state: 'armed' } },
          );
        }
      }
    }

    return enqueued;
  }

  /**
   * `tx2`: Fenced settlement transaction.
   *
   * - CAS on `(reservationId, expectedState, expectedOwnerEpoch, expectedAttemptEpoch)`.
   * - Late verified usage on `expired_unstarted` writes a `quota_incidents` entry
   *   and emits a critical `quota.reconciliation_anomaly` alert without modifying balances.
   * - Writes 1 `quota_usage_receipt` (`90d` retention).
   * - Updates pinned `(balanceId, resetGeneration)` via Euclidean division.
   * - Tracks `providerMismatchDebtFemto` if `settledFemto > heldFemto`.
   * - Enqueues `quota_metering_outbox` ONLY when `meteringOutboxMode === 'enabled'`.
   */
  async settleReservation(input: SettleReservationInput): Promise<SettleReservationResult> {
    if (input.settledFemto < 0n) {
      throw new RangeError('settledFemto must be non-negative');
    }
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();

    return this.docs.transaction(async (tx) => {
      const rows = await tx.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
        reservationId: input.reservationId,
      });
      const res = rows[0];
      if (!res) {
        return {
          status: 'stale_callback_discarded' as const,
          reservationId: input.reservationId,
        };
      }

      // Invariant violation: verified usage arrived for an expired_unstarted reservation.
      if (res.state === 'expired_unstarted' && input.settledFemto > 0n) {
        const incidentId = `late_usage:${res.reservationId}:${input.expectedAttemptEpoch}`;
        const existingIncident = (
          await tx.find<QuotaIncidentRecord>(QUOTA_COLLECTIONS.incidents, {
            incidentId,
          })
        )[0];
        if (!existingIncident) {
          await tx.insertOne<QuotaIncidentRecord>(QUOTA_COLLECTIONS.incidents, {
            incidentId,
            kind: 'reconciliation_anomaly',
            severity: 'critical',
            installationId: res.installationId,
            tenantId: res.tenantId,
            projectId: res.projectId,
            scopeKey: res.allocations[0]?.scopeKey ?? '',
            reservationId: res.reservationId,
            summary: `Verified usage (${input.settledFemto.toString()} femto) received for expired_unstarted reservation ${res.reservationId}.`,
            details: {
              reservationId: res.reservationId,
              attemptEpoch: String(input.expectedAttemptEpoch),
              settledFemto: input.settledFemto.toString(),
            },
            resolved: false,
            occurredAtMs: nowMs,
          });
          await this.enqueueAlert(tx, {
            eventName: 'quota.reconciliation_anomaly',
            severity: 'critical',
            installationId: res.installationId,
            tenantId: res.tenantId,
            projectId: res.projectId,
            scopeKey: res.allocations[0]?.scopeKey ?? '',
            resource: res.resource,
            metric: res.metric,
            summary: `Reconciliation anomaly: verified usage on expired_unstarted reservation ${res.reservationId}.`,
            deliveryKey: `anomaly:${res.reservationId}:${input.expectedAttemptEpoch}`,
            occurredAtMs: nowMs,
          });
          await this.appendLedgerEvent(tx, {
            type: 'reconciliation_anomaly',
            installationId: res.installationId,
            tenantId: res.tenantId,
            projectId: res.projectId,
            scopeKey: res.allocations[0]?.scopeKey ?? '',
            resource: res.resource,
            metric: res.metric,
            windowBucketKey: res.allocations[0]?.windowBucketKey ?? '',
            resetGeneration: res.allocations[0]?.resetGeneration ?? 0,
            reservationId: res.reservationId,
            amountFemto: input.settledFemto.toString(),
            actorId: res.subjectId,
            reason: 'late_usage_on_expired_unstarted',
            occurredAtMs: nowMs,
          });
        }
        return {
          status: 'reconciliation_anomaly' as const,
          reservationId: res.reservationId,
          incidentId,
        };
      }

      const isExactMatch =
        res.state === input.expectedState &&
        res.ownerEpoch === input.expectedOwnerEpoch &&
        res.activeAttemptEpoch === input.expectedAttemptEpoch;
      const isPendingReconciliationAttemptMatch =
        res.state === 'pending_reconciliation' &&
        res.activeAttemptEpoch === input.expectedAttemptEpoch &&
        (input.expectedState === 'dispatched' ||
          input.expectedState === 'pending_reconciliation');

      if (!isExactMatch && !isPendingReconciliationAttemptMatch) {
        return {
          status: 'stale_callback_discarded' as const,
          reservationId: input.reservationId,
        };
      }

      const updatedRes = await tx.updateOne<QuotaReservationRecord>(
        QUOTA_COLLECTIONS.reservations,
        {
          reservationId: res.reservationId,
          state: res.state,
          ownerEpoch: res.ownerEpoch,
          activeAttemptEpoch: res.activeAttemptEpoch,
        },
        {
          $set: {
            state: 'settled',
            ownerEpoch: res.ownerEpoch + 1,
            settledAtMs: nowMs,
          },
        },
      );
      if (!updatedRes) {
        return {
          status: 'stale_callback_discarded' as const,
          reservationId: input.reservationId,
        };
      }

      const heldFemto = parseBigIntString(res.requestedHoldFemto, 'requestedHoldFemto');
      const baseSettledFemto =
        input.settledFemto > heldFemto ? heldFemto : input.settledFemto;
      const overageFemto =
        input.settledFemto > heldFemto ? input.settledFemto - heldFemto : 0n;
      const totalChargedFemto = baseSettledFemto + overageFemto;
      const pricingMismatch = overageFemto > 0n;

      const receiptId = randomUUID();
      const allocationSnapshots: QuotaReceiptAllocationSnapshot[] = res.allocations.map(
        (alloc) => ({
          balanceId: alloc.balanceId,
          policyId: alloc.policyId,
          scopeType: alloc.scopeType,
          scopeId: alloc.scopeId,
          scopeKey: alloc.scopeKey,
          window: alloc.window,
          windowBucketKey: alloc.windowBucketKey,
          resetGeneration: alloc.resetGeneration,
          heldFemto: alloc.heldFemto,
        }),
      );

      const receipt = await tx.insertOne<QuotaUsageReceiptRecord>(
        QUOTA_COLLECTIONS.usageReceipts,
        {
          receiptId,
          reservationId: res.reservationId,
          operationId: res.operationId,
          installationId: res.installationId,
          tenantId: res.tenantId,
          projectId: res.projectId,
          subjectKind: res.subjectKind,
          subjectId: res.subjectId,
          resource: res.resource,
          metric: res.metric,
          ...(input.usage?.provider ? { provider: input.usage.provider } : {}),
          ...(input.usage?.model ? { model: input.usage.model } : {}),
          ...(input.usage?.inputTokens !== undefined ? { inputTokens: input.usage.inputTokens } : {}),
          ...(input.usage?.cachedReadTokens !== undefined
            ? { cachedReadTokens: input.usage.cachedReadTokens }
            : {}),
          ...(input.usage?.cacheWrite5mTokens !== undefined
            ? { cacheWrite5mTokens: input.usage.cacheWrite5mTokens }
            : {}),
          ...(input.usage?.cacheWrite1hTokens !== undefined
            ? { cacheWrite1hTokens: input.usage.cacheWrite1hTokens }
            : {}),
          ...(input.usage?.outputTokens !== undefined ? { outputTokens: input.usage.outputTokens } : {}),
          ...(input.usage?.reasoningOutputTokens !== undefined
            ? { reasoningOutputTokens: input.usage.reasoningOutputTokens }
            : {}),
          ...(input.usage?.providerCostUsd !== undefined
            ? { providerCostUsd: input.usage.providerCostUsd }
            : {}),
          ...(input.reportedProviderCostFemto !== undefined
            ? { reportedProviderCostFemto: input.reportedProviderCostFemto }
            : {}),
          pricingSource:
            input.usage?.pricingSource ??
            res.pricingDecision?.source ??
            'builtin',
          pricingRevision:
            res.pricingDecision?.catalogRevision ??
            input.usage?.pricingRevision ??
            res.pricingRevision,
          ...(res.pricingDecision ? { pricingDecision: res.pricingDecision } : {}),
          usageStatus: input.usageStatus ?? input.usage?.usageStatus ?? 'verified',
          pricingMismatch,
          heldFemto: heldFemto.toString(),
          settledFemto: baseSettledFemto.toString(),
          overageFemto: overageFemto.toString(),
          totalChargedFemto: totalChargedFemto.toString(),
          correctionEpoch: 0,
          allocationSnapshots,
          appliedCorrectionIds: [],
          expiresAtMs: nowMs + DEFAULT_RECEIPT_RETENTION_MS,
        },
      );

      let alertsEnqueued = 0;

      for (const alloc of res.allocations) {
        const balanceRows = await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
          balanceId: alloc.balanceId,
        });
        const balance = balanceRows[0];
        if (!balance) {
          throw new Error(`Pinned balance ${alloc.balanceId} missing during settlement`);
        }

        const prevSettledNano = parseBigIntString(balance.settledNano, 'settledNano');
        const prevCarryFemto = parseBigIntString(
          balance.fractionalCarryFemto,
          'fractionalCarryFemto',
        );
        const prevHeldFemto = parseBigIntString(balance.heldFemto, 'heldFemto');
        const prevDebtFemto = parseBigIntString(
          balance.providerMismatchDebtFemto,
          'providerMismatchDebtFemto',
        );

        const allocHold = parseBigIntString(alloc.heldFemto, 'alloc.heldFemto');
        const nextHeldFemto = prevHeldFemto - allocHold;
        if (nextHeldFemto < 0n) {
          throw new Error(`Balance heldFemto underflow on ${balance.balanceId}`);
        }

        let nextSettledNano: bigint;
        let nextCarryFemto: bigint;
        let combinedSettledScaled: bigint;
        if (res.metric === 'ai.cost_nano_usd') {
          combinedSettledScaled =
            prevSettledNano * FEMTO_PER_NANO + prevCarryFemto + baseSettledFemto;
          const divided = euclideanDivideFemtoToNano(combinedSettledScaled);
          nextSettledNano = divided.nano;
          nextCarryFemto = divided.carryFemto;
        } else {
          nextSettledNano = prevSettledNano + baseSettledFemto;
          nextCarryFemto = prevCarryFemto;
          combinedSettledScaled = nextSettledNano + nextCarryFemto;
        }
        const nextDebtFemto = prevDebtFemto + overageFemto;

        const settleEvent = await this.appendLedgerEvent(tx, {
          type: 'settle',
          installationId: res.installationId,
          tenantId: res.tenantId,
          projectId: res.projectId,
          scopeKey: alloc.scopeKey,
          resource: res.resource,
          metric: res.metric,
          windowBucketKey: alloc.windowBucketKey,
          resetGeneration: alloc.resetGeneration,
          reservationId: res.reservationId,
          receiptId,
          amountFemto: baseSettledFemto.toString(),
          actorId: res.subjectId,
          occurredAtMs: nowMs,
        });

        let latestSeq = settleEvent.monotonicSeq;
        if (overageFemto > 0n) {
          const debtEvent = await this.appendLedgerEvent(tx, {
            type: 'overage_debt',
            installationId: res.installationId,
            tenantId: res.tenantId,
            projectId: res.projectId,
            scopeKey: alloc.scopeKey,
            resource: res.resource,
            metric: res.metric,
            windowBucketKey: alloc.windowBucketKey,
            resetGeneration: alloc.resetGeneration,
            reservationId: res.reservationId,
            receiptId,
            amountFemto: overageFemto.toString(),
            actorId: res.subjectId,
            occurredAtMs: nowMs,
          });
          latestSeq = debtEvent.monotonicSeq;
        }

        await tx.updateById<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, balance.id, {
          $set: {
            settledNano: nextSettledNano.toString(),
            fractionalCarryFemto: nextCarryFemto.toString(),
            heldFemto: nextHeldFemto.toString(),
            providerMismatchDebtFemto: nextDebtFemto.toString(),
            monotonicSeq: latestSeq,
            revision: (balance.revision ?? 0) + 1,
          },
        });

        const totalCommitted = combinedSettledScaled + nextHeldFemto + nextDebtFemto;
        alertsEnqueued += await this.evaluateThresholdsInTx(
          tx,
          alloc,
          balance,
          totalCommitted,
          res,
          nowMs,
        );
      }

      if (pricingMismatch) {
        await tx.insertOne<QuotaIncidentRecord>(QUOTA_COLLECTIONS.incidents, {
          incidentId: randomUUID(),
          kind: 'pricing_mismatch',
          severity: 'warning',
          installationId: res.installationId,
          tenantId: res.tenantId,
          projectId: res.projectId,
          scopeKey: res.allocations[0]?.scopeKey ?? '',
          reservationId: res.reservationId,
          receiptId,
          summary: `Settled amount (${input.settledFemto.toString()}) exceeded held ceiling (${heldFemto.toString()}).`,
          details: {
            heldFemto: heldFemto.toString(),
            settledFemto: input.settledFemto.toString(),
            overageFemto: overageFemto.toString(),
          },
          resolved: false,
          occurredAtMs: nowMs,
        });
        await this.enqueueAlert(tx, {
          eventName: 'quota.pricing_mismatch',
          severity: 'warning',
          installationId: res.installationId,
          tenantId: res.tenantId,
          projectId: res.projectId,
          scopeKey: res.allocations[0]?.scopeKey ?? '',
          resource: res.resource,
          metric: res.metric,
          summary: `Pricing mismatch accrued ${overageFemto.toString()} femto_usd debt on receipt ${receiptId}.`,
          deliveryKey: `mismatch:${receiptId}`,
          occurredAtMs: nowMs,
        });
        alertsEnqueued += 1;
      }

      if (this.meteringOutboxMode === 'enabled') {
        const ingestSeq = await this.nextSequence(tx, METERING_SEQ_KEY, nowMs);
        await tx.insertOne<QuotaMeteringOutboxRecord>(QUOTA_COLLECTIONS.meteringOutbox, {
          outboxId: randomUUID(),
          ingestSeq,
          receiptId,
          operationId: res.operationId,
          installationId: res.installationId,
          tenantId: res.tenantId,
          projectId: res.projectId,
          subjectKind: res.subjectKind,
          subjectId: res.subjectId,
          resource: res.resource,
          metric: res.metric,
          quantityCanonical: totalChargedFemto.toString(),
          unit: res.metric === 'ai.cost_nano_usd' ? 'femto_usd' : 'count',
          status: 'pending',
          occurredAtMs: nowMs,
        });
      }

      return {
        status: 'settled' as const,
        receipt,
        reservation: updatedRes,
        pricingMismatch,
        alertsEnqueued,
      };
    });
  }

  /**
   * Release a reservation strictly for confirmed zero-liability failures.
   */
  async releaseZeroLiability(
    reservationId: string,
    attemptEpoch: number,
    reason: string,
    nowMs?: number,
  ): Promise<QuotaReservationRecord | null> {
    await this.ensureCollections();
    const ts = nowMs ?? this.now();
    return this.docs.transaction(async (tx) => {
      const rows = await tx.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
        reservationId,
      });
      const res = rows[0];
      if (!res) {
        return null;
      }
      if (res.state !== 'reserved' && res.state !== 'dispatched') {
        return null;
      }
      if (res.activeAttemptEpoch !== attemptEpoch) {
        return null;
      }
      return this.releaseReservationInTx(tx, res, reason, ts, 'released');
    });
  }

  /**
   * Mark a dispatched reservation as `pending_reconciliation`, retaining the
   * full `heldFemto` ceiling.
   */
  async markPendingReconciliation(
    reservationId: string,
    attemptEpoch: number,
    reason: string,
    nowMs?: number,
  ): Promise<QuotaReservationRecord | null> {
    await this.ensureCollections();
    const ts = nowMs ?? this.now();
    return this.docs.transaction(async (tx) => {
      const rows = await tx.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
        reservationId,
      });
      const res = rows[0];
      if (!res || res.state !== 'dispatched' || res.activeAttemptEpoch !== attemptEpoch) {
        return null;
      }
      const updated = await tx.updateOne<QuotaReservationRecord>(
        QUOTA_COLLECTIONS.reservations,
        {
          reservationId,
          state: 'dispatched',
          ownerEpoch: res.ownerEpoch,
          activeAttemptEpoch: attemptEpoch,
        },
        {
          $set: {
            state: 'pending_reconciliation',
            ownerEpoch: res.ownerEpoch + 1,
            reconciliationStartedAtMs: ts,
            releaseReason: reason,
          },
        },
      );
      if (!updated) {
        return null;
      }
      for (const alloc of res.allocations) {
        await this.appendLedgerEvent(tx, {
          type: 'pending_reconciliation',
          installationId: res.installationId,
          tenantId: res.tenantId,
          projectId: res.projectId,
          scopeKey: alloc.scopeKey,
          resource: res.resource,
          metric: res.metric,
          windowBucketKey: alloc.windowBucketKey,
          resetGeneration: alloc.resetGeneration,
          reservationId,
          amountFemto: alloc.heldFemto,
          actorId: res.subjectId,
          reason,
          occurredAtMs: ts,
        });
      }
      return updated;
    });
  }

  /**
   * Sweep expired reservation leases:
   *   - `reserved` -> `expired_unstarted` (releases hold)
   *   - `dispatched` -> `pending_reconciliation` (retains hold)
   *   - `pending_reconciliation` past `reconciliationTimeoutMs` -> `settled`
   *     with `usageStatus: 'finalized_conservative_ceiling'` at full `heldFemto`
   */
  async sweepExpiredLeases(
    nowMs?: number,
    filterOrTimeout?: SweepExpiredLeasesFilter | number,
    reconciliationTimeoutMs: number = DEFAULT_RECONCILIATION_TIMEOUT_MS,
  ): Promise<SweepExpiredLeasesResult> {
    await this.ensureCollections();
    const ts = nowMs ?? this.now();
    const filter: SweepExpiredLeasesFilter =
      typeof filterOrTimeout === 'number'
        ? { reconciliationTimeoutMs: filterOrTimeout }
        : filterOrTimeout ?? {};
    const effectiveTimeoutMs =
      filter.reconciliationTimeoutMs ?? reconciliationTimeoutMs;
    const scopeFilter: Record<string, string> = {};
    if (filter.installationId !== undefined) {
      scopeFilter.installationId = filter.installationId;
    }
    if (filter.tenantId !== undefined) {
      scopeFilter.tenantId = filter.tenantId;
    }
    if (filter.projectId !== undefined) {
      scopeFilter.projectId = filter.projectId;
    }
    const result: SweepExpiredLeasesResult = {
      expiredUnstarted: [],
      movedToPendingReconciliation: [],
      finalizedConservativeCeiling: [],
    };

    const expiredReserved = await this.docs.find<QuotaReservationRecord>(
      QUOTA_COLLECTIONS.reservations,
      { ...scopeFilter, state: 'reserved', leaseExpiresAtMs: { $lte: ts } },
    );
    for (const res of expiredReserved) {
      const done = await this.docs.transaction(async (tx) => {
        const fresh = (
          await tx.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
            reservationId: res.reservationId,
          })
        )[0];
        if (!fresh || fresh.state !== 'reserved' || fresh.leaseExpiresAtMs > ts) {
          return false;
        }
        await this.releaseReservationInTx(
          tx,
          fresh,
          'lease_expired_unstarted',
          ts,
          'expired_unstarted',
        );
        return true;
      });
      if (done) {
        result.expiredUnstarted.push(res.reservationId);
      }
    }

    const expiredDispatched = await this.docs.find<QuotaReservationRecord>(
      QUOTA_COLLECTIONS.reservations,
      { ...scopeFilter, state: 'dispatched', leaseExpiresAtMs: { $lte: ts } },
    );
    for (const res of expiredDispatched) {
      const moved = await this.markPendingReconciliation(
        res.reservationId,
        res.activeAttemptEpoch,
        'lease_expired_dispatched',
        ts,
      );
      if (moved) {
        result.movedToPendingReconciliation.push(res.reservationId);
      }
    }

    const pending = await this.docs.find<QuotaReservationRecord>(
      QUOTA_COLLECTIONS.reservations,
      { ...scopeFilter, state: 'pending_reconciliation' },
    );
    for (const res of pending) {
      const startedAt = res.reconciliationStartedAtMs ?? res.leaseExpiresAtMs;
      if (startedAt + effectiveTimeoutMs > ts) {
        continue;
      }
      const settled = await this.settleReservation({
        reservationId: res.reservationId,
        expectedState: 'pending_reconciliation',
        expectedOwnerEpoch: res.ownerEpoch,
        expectedAttemptEpoch: res.activeAttemptEpoch,
        settledFemto: parseBigIntString(res.requestedHoldFemto, 'requestedHoldFemto'),
        usageStatus: 'finalized_conservative_ceiling',
        nowMs: ts,
      });
      if (settled.status === 'settled') {
        result.finalizedConservativeCeiling.push(res.reservationId);
      }
    }

    return result;
  }

  /**
   * 90-day receipt-based signed correction CAS.
   *
   * - Operates directly on `quota_usage_receipts` (never requires pruned `quota_reservations`).
   * - Idempotent on `appliedCorrectionIds[]`.
   * - Enforces `newReceiptTotalFemto = receipt.totalChargedFemto + signedDeltaFemto >= 0n`
   *   (throws `KB_QUOTA_INVALID_CORRECTION` with 0 mutation otherwise).
   * - On downward correction, reverses `overageFemto` / `providerMismatchDebtFemto` FIRST,
   *   then reduces `settledNano * 1_000_000n + fractionalCarryFemto` via Euclidean division.
   */
  async applyReceiptCorrection(
    input: ApplyReceiptCorrectionInput,
  ): Promise<ApplyReceiptCorrectionResult> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();

    return this.docs.transaction(async (tx) => {
      const rows = await tx.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {
        receiptId: input.receiptId,
      });
      const receipt = rows[0];
      if (!receipt) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_QUOTA_INVALID_CORRECTION', {
            details: {
              receiptId: input.receiptId,
              correctionId: input.correctionId,
              reason: 'receipt_not_found',
            },
          }),
        );
      }

      if (receipt.appliedCorrectionIds.includes(input.correctionId)) {
        return {
          status: 'already_applied' as const,
          receipt,
          overageReversalFemto: 0n,
          settledDeltaFemto: 0n,
          overageAddedFemto: 0n,
        };
      }

      if (receipt.correctionEpoch !== input.expectedCorrectionEpoch) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_QUOTA_INVALID_CORRECTION', {
            details: {
              receiptId: input.receiptId,
              correctionId: input.correctionId,
              reason: 'correction_epoch_mismatch',
            },
          }),
        );
      }

      const currentSettled = parseBigIntString(receipt.settledFemto, 'settledFemto');
      const currentOverage = parseBigIntString(receipt.overageFemto, 'overageFemto');
      const currentTotal = parseBigIntString(receipt.totalChargedFemto, 'totalChargedFemto');
      const heldFemto = parseBigIntString(receipt.heldFemto, 'heldFemto');

      const newTotal = currentTotal + input.signedDeltaFemto;
      if (newTotal < 0n) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_QUOTA_INVALID_CORRECTION', {
            details: {
              receiptId: input.receiptId,
              correctionId: input.correctionId,
              reason: 'negative_receipt_total_forbidden',
            },
          }),
        );
      }

      let newSettled = currentSettled;
      let newOverage = currentOverage;
      let overageReversalFemto = 0n;
      let settledDeltaFemto = 0n;
      let overageAddedFemto = 0n;

      if (input.signedDeltaFemto < 0n) {
        // Debt-first reversal!
        const reduction = -input.signedDeltaFemto;
        overageReversalFemto = reduction <= currentOverage ? reduction : currentOverage;
        const settledReduction = reduction - overageReversalFemto;
        newOverage = currentOverage - overageReversalFemto;
        newSettled = currentSettled - settledReduction;
        settledDeltaFemto = -settledReduction;
      } else if (input.signedDeltaFemto > 0n) {
        const headroomToHeld = heldFemto > currentSettled ? heldFemto - currentSettled : 0n;
        const baseAddition =
          input.signedDeltaFemto <= headroomToHeld ? input.signedDeltaFemto : headroomToHeld;
        overageAddedFemto = input.signedDeltaFemto - baseAddition;
        newSettled = currentSettled + baseAddition;
        newOverage = currentOverage + overageAddedFemto;
        settledDeltaFemto = baseAddition;
      }

      const updatedReceipt = await tx.updateOne<QuotaUsageReceiptRecord>(
        QUOTA_COLLECTIONS.usageReceipts,
        {
          receiptId: receipt.receiptId,
          correctionEpoch: input.expectedCorrectionEpoch,
        },
        {
          $set: {
            settledFemto: newSettled.toString(),
            overageFemto: newOverage.toString(),
            totalChargedFemto: newTotal.toString(),
            pricingMismatch: newOverage > 0n || receipt.pricingMismatch,
            correctionEpoch: receipt.correctionEpoch + 1,
            appliedCorrectionIds: [...receipt.appliedCorrectionIds, input.correctionId],
          },
        },
      );
      if (!updatedReceipt) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_QUOTA_INVALID_CORRECTION', {
            details: {
              receiptId: input.receiptId,
              correctionId: input.correctionId,
              reason: 'correction_cas_conflict',
            },
          }),
        );
      }

      for (const snap of receipt.allocationSnapshots) {
        const balanceRows = await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
          balanceId: snap.balanceId,
        });
        const balance = balanceRows[0];
        if (!balance) {
          throw new Error(`Pinned balance ${snap.balanceId} missing during correction`);
        }

        const prevSettledNano = parseBigIntString(balance.settledNano, 'settledNano');
        const prevCarryFemto = parseBigIntString(
          balance.fractionalCarryFemto,
          'fractionalCarryFemto',
        );
        const prevDebtFemto = parseBigIntString(
          balance.providerMismatchDebtFemto,
          'providerMismatchDebtFemto',
        );

        const nextDebtFemto = prevDebtFemto - overageReversalFemto + overageAddedFemto;
        if (nextDebtFemto < 0n) {
          throw new Error(`providerMismatchDebtFemto underflow on ${balance.balanceId}`);
        }
        let nextSettledNano: bigint;
        let nextCarryFemto: bigint;
        if (receipt.metric === 'ai.cost_nano_usd') {
          const nextCombinedSettled =
            prevSettledNano * FEMTO_PER_NANO + prevCarryFemto + settledDeltaFemto;
          if (nextCombinedSettled < 0n) {
            throw new Error(`settledFemto underflow on ${balance.balanceId}`);
          }
          const divided = euclideanDivideFemtoToNano(nextCombinedSettled);
          nextSettledNano = divided.nano;
          nextCarryFemto = divided.carryFemto;
        } else {
          nextSettledNano = prevSettledNano + settledDeltaFemto;
          if (nextSettledNano < 0n) {
            throw new Error(`settledFemto underflow on ${balance.balanceId}`);
          }
          nextCarryFemto = prevCarryFemto;
        }

        let latestSeq = balance.monotonicSeq;
        if (overageReversalFemto > 0n) {
          const ev = await this.appendLedgerEvent(tx, {
            type: 'overage_reversal',
            installationId: receipt.installationId,
            tenantId: receipt.tenantId,
            projectId: receipt.projectId,
            scopeKey: snap.scopeKey,
            resource: receipt.resource,
            metric: receipt.metric,
            windowBucketKey: snap.windowBucketKey,
            resetGeneration: snap.resetGeneration,
            receiptId: receipt.receiptId,
            correctionId: input.correctionId,
            amountFemto: (-overageReversalFemto).toString(),
            actorId: input.actorId,
            reason: input.reason,
            occurredAtMs: nowMs,
          });
          latestSeq = ev.monotonicSeq;
        }
        if (overageAddedFemto > 0n) {
          const ev = await this.appendLedgerEvent(tx, {
            type: 'overage_debt',
            installationId: receipt.installationId,
            tenantId: receipt.tenantId,
            projectId: receipt.projectId,
            scopeKey: snap.scopeKey,
            resource: receipt.resource,
            metric: receipt.metric,
            windowBucketKey: snap.windowBucketKey,
            resetGeneration: snap.resetGeneration,
            receiptId: receipt.receiptId,
            correctionId: input.correctionId,
            amountFemto: overageAddedFemto.toString(),
            actorId: input.actorId,
            reason: input.reason,
            occurredAtMs: nowMs,
          });
          latestSeq = ev.monotonicSeq;
        }
        const adjustEv = await this.appendLedgerEvent(tx, {
          type: 'adjust',
          installationId: receipt.installationId,
          tenantId: receipt.tenantId,
          projectId: receipt.projectId,
          scopeKey: snap.scopeKey,
          resource: receipt.resource,
          metric: receipt.metric,
          windowBucketKey: snap.windowBucketKey,
          resetGeneration: snap.resetGeneration,
          receiptId: receipt.receiptId,
          correctionId: input.correctionId,
          amountFemto: input.signedDeltaFemto.toString(),
          actorId: input.actorId,
          reason: input.reason,
          occurredAtMs: nowMs,
        });
        latestSeq = adjustEv.monotonicSeq;

        await tx.updateById<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, balance.id, {
          $set: {
            settledNano: nextSettledNano.toString(),
            fractionalCarryFemto: nextCarryFemto.toString(),
            providerMismatchDebtFemto: nextDebtFemto.toString(),
            monotonicSeq: latestSeq,
            revision: (balance.revision ?? 0) + 1,
          },
        });
      }

      if (overageAddedFemto > 0n) {
        await tx.insertOne<QuotaIncidentRecord>(QUOTA_COLLECTIONS.incidents, {
          incidentId: randomUUID(),
          kind: 'pricing_mismatch',
          severity: 'warning',
          installationId: receipt.installationId,
          tenantId: receipt.tenantId,
          projectId: receipt.projectId,
          scopeKey: receipt.allocationSnapshots[0]?.scopeKey ?? '',
          receiptId: receipt.receiptId,
          summary: `Upward correction ${input.correctionId} accrued ${overageAddedFemto.toString()} femto_usd debt.`,
          details: {
            receiptId: receipt.receiptId,
            correctionId: input.correctionId,
            overageAddedFemto: overageAddedFemto.toString(),
          },
          resolved: false,
          occurredAtMs: nowMs,
        });
        await this.enqueueAlert(tx, {
          eventName: 'quota.pricing_mismatch',
          severity: 'warning',
          installationId: receipt.installationId,
          tenantId: receipt.tenantId,
          projectId: receipt.projectId,
          scopeKey: receipt.allocationSnapshots[0]?.scopeKey ?? '',
          resource: receipt.resource,
          metric: receipt.metric,
          summary: `Upward correction ${input.correctionId} pushed receipt ${receipt.receiptId} over held ceiling.`,
          deliveryKey: `mismatch:${receipt.receiptId}:${input.correctionId}`,
          occurredAtMs: nowMs,
        });
      }

      return {
        status: 'applied' as const,
        receipt: updatedReceipt,
        overageReversalFemto,
        settledDeltaFemto,
        overageAddedFemto,
      };
    });
  }

  /**
   * Advance `resetGeneration` on the active window balance without erasing
   * historical receipts or disrupting in-flight calls pinned to generation `G`.
   */
  async resetWindow(input: {
    policyId: string;
    actorId?: string;
    reason?: string;
    nowMs?: number;
  }): Promise<QuotaBalanceRecord> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();

    return this.docs.transaction(async (tx) => {
      const policy = (
        await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          policyId: input.policyId,
        })
      )[0];
      if (!policy || policy.archivedAtMs !== undefined) {
        throw new Error(`Quota policy ${input.policyId} not found`);
      }
      if (policy.window === 'gauge' || policy.window === 'per_call') {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              field: 'window',
              reason: `Cannot reset a ${policy.window} quota policy window.`,
            },
            message: `Cannot reset quota policy ${policy.policyId} with window "${policy.window}".`,
          }),
        );
      }
      const windowBucketKey = buildUtcWindowBucketKey(policy.window, nowMs);
      const current = await this.getOrCreateActiveBalance(tx, policy, windowBucketKey);
      const nextGen = current.resetGeneration + 1;
      const newBalanceId = balanceKey(policy.scopeKey, policy.metric, windowBucketKey, nextGen);

      const ev = await this.appendLedgerEvent(tx, {
        type: 'reset',
        installationId: policy.installationId,
        tenantId: policy.tenantId,
        projectId: policy.projectId,
        scopeKey: policy.scopeKey,
        resource: policy.resource,
        metric: policy.metric,
        windowBucketKey,
        resetGeneration: nextGen,
        policyId: policy.policyId,
        amountFemto: '0',
        actorId: input.actorId,
        reason: input.reason ?? 'manual_window_reset',
        occurredAtMs: nowMs,
      });

      const created = await tx.insertOne<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
        balanceId: newBalanceId,
        installationId: policy.installationId,
        tenantId: policy.tenantId,
        projectId: policy.projectId,
        scopeType: policy.scopeType,
        scopeId: policy.scopeId,
        scopeKey: policy.scopeKey,
        resource: policy.resource,
        metric: policy.metric,
        windowBucketKey,
        resetGeneration: nextGen,
        settledNano: '0',
        heldFemto: '0',
        providerMismatchDebtFemto: '0',
        fractionalCarryFemto: '0',
        monotonicSeq: ev.monotonicSeq,
        revision: 0,
      });

      const revKey =
        policy.scopeType === 'installation'
          ? `inst:${policy.installationId}`
          : `ten:${policy.tenantId}`;
      await this.bumpRevision(tx, revKey, nowMs);
      return created;
    });
  }

  /** Grant a temporary boost on an active policy and bump policyRevision. */
  async grantBoost(input: {
    policyId: string;
    deltaCanonical: string;
    expiresAtMs?: number;
    actorId: string;
    reason?: string;
    nowMs?: number;
  }): Promise<QuotaPolicyRecord> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();
    const delta = parseBigIntString(input.deltaCanonical, 'deltaCanonical');
    if (delta <= 0n) {
      throw new RangeError('Boost deltaCanonical must be strictly positive');
    }

    const updated = await this.docs.transaction(async (tx) => {
      const policy = (
        await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          policyId: input.policyId,
        })
      )[0];
      if (!policy || policy.archivedAtMs !== undefined) {
        throw new Error(`Quota policy ${input.policyId} not found`);
      }
      const revKey =
        policy.scopeType === 'installation'
          ? `inst:${policy.installationId}`
          : `ten:${policy.tenantId}`;
      const nextRev = await this.bumpRevision(tx, revKey, nowMs);
      const nextResetIso = getNextUtcResetIso(policy.window, nowMs);
      const effectiveExpiresAtMs =
        input.expiresAtMs !== undefined
          ? input.expiresAtMs
          : nextResetIso !== 'never'
            ? Date.parse(nextResetIso)
            : undefined;
      const nextPolicy = await tx.updateById<QuotaPolicyRecord>(
        QUOTA_COLLECTIONS.policies,
        policy.id,
        {
          $set: {
            boost: {
              deltaCanonical: input.deltaCanonical,
              grantedBy: input.actorId,
              grantedAtMs: nowMs,
              ...(effectiveExpiresAtMs !== undefined ? { expiresAtMs: effectiveExpiresAtMs } : {}),
              ...(input.reason !== undefined ? { reason: input.reason } : {}),
            },
            revision: nextRev,
          },
        },
      );
      const scale = policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
      await this.appendLedgerEvent(tx, {
        type: 'boost',
        installationId: policy.installationId,
        tenantId: policy.tenantId,
        projectId: policy.projectId,
        scopeKey: policy.scopeKey,
        resource: policy.resource,
        metric: policy.metric,
        windowBucketKey: buildUtcWindowBucketKey(policy.window, nowMs),
        resetGeneration: 0,
        policyId: policy.policyId,
        amountFemto: (delta * scale).toString(),
        actorId: input.actorId,
        reason: input.reason ?? 'boost_granted',
        occurredAtMs: nowMs,
      });
      return nextPolicy!;
    });

    this.invalidatePolicyCache();
    return updated;
  }

  /** Apply one of the canonical presets and return the previous snapshot for Undo. */
  async applyPreset(input: {
    installationId: string;
    tenantId: string;
    presetId: QuotaPresetId;
    actorId?: string;
    nowMs?: number;
  }): Promise<{
    policyRevision: number;
    previousSnapshot: QuotaPolicyRecord[];
    appliedPolicies: QuotaPolicyRecord[];
  }> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();
    const preset = getQuotaPreset(input.presetId);

    const out = await this.docs.transaction(async (tx) => {
      const existing = (
        await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          installationId: input.installationId,
          tenantId: input.tenantId,
        })
      ).filter((p) => p.archivedAtMs === undefined);
      const previousSnapshot = existing.map((p) => ({ ...p }));
      const nextRev = await this.bumpRevision(tx, `ten:${input.tenantId}`, nowMs);
      const appliedPolicies: QuotaPolicyRecord[] = [];

      for (const spec of preset.policies) {
        const norm = normalizeScopeCoordinate({
          installationId: input.installationId,
          tenantId: input.tenantId,
          projectId: '_org',
          scopeType: spec.scopeType,
          scopeId: spec.scopeType === 'tenant' ? input.tenantId : '_default',
        });
        const scopeKey = buildScopeKey(norm);
        const match = existing.find(
          (p) => p.scopeKey === scopeKey && p.metric === spec.metric,
        );
        if (match) {
          const updated = await tx.updateById<QuotaPolicyRecord>(
            QUOTA_COLLECTIONS.policies,
            match.id,
            {
              $set: {
                resource: spec.resource,
                window: spec.window,
                mode: spec.mode,
                limitCanonical: spec.limitCanonical,
                thresholdsPct: [...spec.thresholdsPct],
                unpricedModelPolicy: spec.unpricedModelPolicy,
                revision: nextRev,
              },
              ...(match.boost !== undefined ? { $unset: { boost: 1 } } : {}),
            },
          );
          appliedPolicies.push(updated!);
        } else {
          const created = await tx.insertOne<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
            policyId: randomUUID(),
            installationId: norm.installationId,
            tenantId: norm.tenantId,
            projectId: norm.projectId,
            scopeType: norm.scopeType,
            scopeId: norm.scopeId,
            scopeKey,
            resource: spec.resource,
            metric: spec.metric,
            window: spec.window,
            mode: spec.mode,
            limitCanonical: spec.limitCanonical,
            thresholdsPct: [...spec.thresholdsPct],
            unpricedModelPolicy: spec.unpricedModelPolicy,
            revision: nextRev,
          });
          appliedPolicies.push(created);
        }
      }

      if (input.actorId) {
        await this.recordPolicyMutationAudit(tx, {
          action: 'quota.preset.applied',
          actorId: input.actorId,
          tenantId: input.tenantId,
          details: { presetId: input.presetId, policyRevision: String(nextRev) },
          nowMs,
        });
      }

      return { policyRevision: nextRev, previousSnapshot, appliedPolicies };
    });

    this.invalidatePolicyCache();
    return out;
  }

  /**
   * Restore a prior policy snapshot by writing a NEW monotonic `policyRevision + 1`
   * (never decrementing `policyRevision`).
   */
  async undoPolicyRevision(input: {
    installationId: string;
    tenantId: string;
    targetSnapshot: QuotaPolicyRecord[];
    actorId?: string;
    nowMs?: number;
  }): Promise<{ policyRevision: number; restoredPolicies: QuotaPolicyRecord[] }> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();

    // Validate every snapshot entry before opening/modifying any state.
    const validatedTargets: Array<{
      target: QuotaPolicyRecord;
      norm: ReturnType<typeof normalizeScopeCoordinate>;
      scopeKey: string;
    }> = [];
    for (const target of input.targetSnapshot) {
      if (target.installationId !== input.installationId) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              field: 'targetSnapshot.installationId',
              reason: `Snapshot policy ${target.policyId} belongs to a different installation.`,
            },
            message: 'Snapshot entry installationId does not match request installationId.',
          }),
        );
      }
      if (target.tenantId !== input.tenantId) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              field: 'targetSnapshot.tenantId',
              reason: `Snapshot policy ${target.policyId} belongs to a different tenant.`,
            },
            message: 'Snapshot entry tenantId does not match request tenantId.',
          }),
        );
      }
      if (target.scopeType === 'installation') {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              field: 'targetSnapshot.scopeType',
              reason: `Cannot restore installation-scoped policy ${target.policyId} via tenant undo.`,
            },
            message: 'Snapshot entry scopeType "installation" is not permitted in tenant undo.',
          }),
        );
      }
      let limit: bigint;
      try {
        limit = parseBigIntString(target.limitCanonical, 'limitCanonical');
      } catch (err) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              field: 'targetSnapshot.limitCanonical',
              reason: err instanceof Error ? err.message : 'Invalid limitCanonical.',
            },
            message: 'Snapshot entry limitCanonical must be a non-negative base-10 integer string.',
          }),
        );
      }
      if (limit < 0n) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              field: 'targetSnapshot.limitCanonical',
              reason: 'limitCanonical must be non-negative.',
            },
            message: 'Snapshot entry limitCanonical must be non-negative.',
          }),
        );
      }
      let norm: ReturnType<typeof normalizeScopeCoordinate>;
      let scopeKey: string;
      try {
        norm = normalizeScopeCoordinate({
          installationId: input.installationId,
          tenantId: input.tenantId,
          projectId: target.projectId,
          scopeType: target.scopeType,
          scopeId: target.scopeId,
        });
        scopeKey = buildScopeKey(norm);
      } catch (err) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              field: 'targetSnapshot.scopeKey',
              reason: err instanceof Error ? err.message : 'Invalid scope coordinate.',
            },
            message: 'Snapshot entry has an invalid scope coordinate.',
          }),
        );
      }
      if (target.scopeKey !== undefined && target.scopeKey !== scopeKey) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              field: 'targetSnapshot.scopeKey',
              reason: `Tampered scopeKey for policy ${target.policyId}.`,
            },
            message: 'Snapshot entry scopeKey does not match normalized scope coordinate.',
          }),
        );
      }
      validatedTargets.push({ target, norm, scopeKey });
    }

    const out = await this.docs.transaction(async (tx) => {
      const nextRev = await this.bumpRevision(tx, `ten:${input.tenantId}`, nowMs);
      const current = await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
        installationId: input.installationId,
        tenantId: input.tenantId,
      });

      const snapshotIds = new Set(validatedTargets.map((entry) => entry.target.policyId));
      for (const p of current) {
        if (p.archivedAtMs === undefined && !snapshotIds.has(p.policyId)) {
          await tx.updateById<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, p.id, {
            $set: { archivedAtMs: nowMs, revision: nextRev },
          });
        }
      }

      const restoredPolicies: QuotaPolicyRecord[] = [];
      for (const { target, norm, scopeKey } of validatedTargets) {
        const match = current.find((p) => p.policyId === target.policyId);
        if (match) {
          const updated = await tx.updateById<QuotaPolicyRecord>(
            QUOTA_COLLECTIONS.policies,
            match.id,
            {
              $set: {
                installationId: norm.installationId,
                tenantId: norm.tenantId,
                projectId: norm.projectId,
                scopeType: norm.scopeType,
                scopeId: norm.scopeId,
                scopeKey,
                mode: target.mode,
                window: target.window,
                limitCanonical: target.limitCanonical,
                thresholdsPct: [...target.thresholdsPct],
                unpricedModelPolicy: target.unpricedModelPolicy,
                revision: nextRev,
              },
              $unset: { archivedAtMs: 1 },
            },
          );
          restoredPolicies.push(updated!);
        } else {
          const created = await tx.insertOne<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
            policyId: target.policyId,
            installationId: norm.installationId,
            tenantId: norm.tenantId,
            projectId: norm.projectId,
            scopeType: norm.scopeType,
            scopeId: norm.scopeId,
            scopeKey,
            resource: target.resource,
            metric: target.metric,
            window: target.window,
            mode: target.mode,
            limitCanonical: target.limitCanonical,
            thresholdsPct: [...target.thresholdsPct],
            unpricedModelPolicy: target.unpricedModelPolicy,
            revision: nextRev,
          });
          restoredPolicies.push(created);
        }
      }

      if (input.actorId) {
        await this.recordPolicyMutationAudit(tx, {
          action: 'quota.policy.undo',
          actorId: input.actorId,
          tenantId: input.tenantId,
          details: { policyRevision: String(nextRev) },
          nowMs,
        });
      }

      return { policyRevision: nextRev, restoredPolicies };
    });

    this.invalidatePolicyCache();
    return out;
  }

  /**
   * Class-C per-minute burst limiter backed by `IKVStore` (`0` DB rows/call).
   * Degrades honestly with `volatileKvWarning: true` when KV is unavailable.
   */
  async checkBurstLimit(input: BurstLimitCheckInput): Promise<BurstLimitCheckResult> {
    const nowMs = input.nowMs ?? this.now();
    const cost = input.cost ?? 1;
    const bucket = buildUtcWindowBucketKey('minute', nowMs);
    const resetsAt = getNextUtcResetIso('minute', nowMs);

    if (!this.kv) {
      return {
        allowed: true,
        current: 0,
        limit: input.limit,
        resetsAt,
        volatileKvWarning: true,
      };
    }

    const key = `quota:burst:${input.scopeKey}:${input.metric}:${bucket}`;
    try {
      const current = await this.kv.incr(key, cost, { ttlMs: 120_000 });
      return {
        allowed: current <= input.limit,
        current,
        limit: input.limit,
        resetsAt,
        volatileKvWarning: this.volatileKv,
      };
    } catch (err) {
      this.logger.warn('KV burst limiter unavailable; degrading with volatileKvWarning', {
        metric: input.metric,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        allowed: true,
        current: 0,
        limit: input.limit,
        resetsAt,
        volatileKvWarning: true,
      };
    }
  }

  /**
   * Enforce Class-C per-minute burst policies across the caller's full scope
   * hierarchy (`installation`, `tenant`, `project`/`project_default`, and
   * `user`/`user_default`/`app`/`automation`). Each matched hard policy is
   * counted against its own concrete `effectiveScopeKey` (P1-F).
   */
  async enforceMatchingBurstLimits(input: {
    billing: BillingContext;
    resource: QuotaResource;
    metric: QuotaMetric;
    cost?: number;
    explicitLimit?: number;
    nowMs?: number;
    actorScopeType?: 'user' | 'automation' | 'app';
  }): Promise<void> {
    if (input.billing.fundingClass === 'platform_system') {
      return;
    }
    const nowMs = input.nowMs ?? this.now();
    const cost = input.cost ?? 1;

    if (input.explicitLimit !== undefined) {
      const explicitScopeKey = buildScopeKey({
        installationId: input.billing.installationId,
        tenantId: input.billing.tenantId,
        projectId: input.billing.projectId,
        scopeType: 'project',
        scopeId: input.billing.projectId,
      });
      const res = await this.checkBurstLimit({
        scopeKey: explicitScopeKey,
        resource: input.resource,
        metric: input.metric,
        limit: input.explicitLimit,
        cost,
        nowMs,
      });
      if (!res.allowed) {
        throw new ErrorEnvelopeError(
          createQuotaExceededEnvelope({
            scopeType: 'project',
            scopeId: input.billing.projectId,
            resource: input.resource,
            metric: input.metric,
            window: 'minute',
            effectiveLimit: String(res.limit),
            settled: String(res.current),
            held: '0',
            available: '0',
            resetsAt: res.resetsAt,
            parentHealth: 'exhausted',
            retryable: false,
            recoveryActions: ['wait_for_reset', 'request_limit_increase'],
            ...(res.volatileKvWarning ? { volatileKvWarning: true } : {}),
          }),
        );
      }
    }

    await this.ensureCollections();
    const active = await this.docs.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
      installationId: input.billing.installationId,
      metric: input.metric,
    });
    const candidates = active.filter(
      (p) =>
        p.archivedAtMs === undefined &&
        p.window === 'minute' &&
        metricMatches(p, input.resource, input.metric),
    );
    if (candidates.length === 0) {
      return;
    }
    const matched = this.matchPoliciesForChain(
      candidates,
      input.billing,
      input.actorScopeType,
    );
    for (const item of matched) {
      if (item.policy.mode !== 'hard') {
        continue;
      }
      const limit = Number(effectivePolicyLimitFemto(item.policy, nowMs));
      if (!Number.isFinite(limit) || limit < 0) {
        continue;
      }
      const res = await this.checkBurstLimit({
        scopeKey: item.effectiveScopeKey,
        resource: input.resource,
        metric: input.metric,
        limit,
        cost,
        nowMs,
      });
      if (!res.allowed) {
        const isOwnScope = isOwnQuotaScope(item.effectiveScopeType, item.effectiveScopeId);
        const rawDetails = {
          scopeType: item.effectiveScopeType,
          scopeId: item.effectiveScopeId,
          resource: input.resource,
          metric: input.metric,
          window: 'minute' as const,
          effectiveLimit: String(res.limit),
          settled: String(res.current),
          held: '0',
          available: '0',
          resetsAt: res.resetsAt,
          parentHealth: 'exhausted' as const,
          retryable: false as const,
          recoveryActions: ['wait_for_reset', 'request_limit_increase'],
          ...(res.volatileKvWarning ? { volatileKvWarning: true } : {}),
        };
        throw new ErrorEnvelopeError(
          createQuotaExceededEnvelope(redactQuotaDetailsForCaller(rawDetails, isOwnScope)),
        );
      }
    }
  }

  /**
   * Enforce Class-D per-call limits across the caller's full scope hierarchy
   * (`installation`, `tenant`, `project`/`project_default`, and
   * `user`/`user_default`/`app`/`automation`), plus an optional static
   * operational ceiling (`explicitLimit`).
   */
  async enforceMatchingPerCallLimits(input: {
    billing: BillingContext;
    resource: QuotaResource;
    metric: QuotaMetric;
    value: bigint;
    explicitLimit?: bigint;
    nowMs?: number;
    actorScopeType?: 'user' | 'automation' | 'app';
    recoveryActions?: string[];
  }): Promise<void> {
    if (input.billing.fundingClass === 'platform_system') {
      return;
    }
    const nowMs = input.nowMs ?? this.now();
    const recoveryActions = input.recoveryActions ?? ['reduce_request_size', 'request_limit_increase'];

    if (input.explicitLimit !== undefined && input.value > input.explicitLimit) {
      throw new ErrorEnvelopeError(
        createQuotaExceededEnvelope({
          scopeType: 'project',
          scopeId: input.billing.projectId,
          resource: input.resource,
          metric: input.metric,
          window: 'per_call',
          effectiveLimit: input.explicitLimit.toString(),
          settled: input.value.toString(),
          held: '0',
          available: '0',
          resetsAt: 'never',
          parentHealth: 'healthy',
          retryable: false,
          recoveryActions,
        }),
      );
    }

    await this.ensureCollections();
    if (await this.isLocalFastPathHit(input.billing, nowMs)) {
      return;
    }

    const active = await this.docs.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
      installationId: input.billing.installationId,
      metric: input.metric,
    });
    const candidates = active.filter(
      (p) =>
        p.archivedAtMs === undefined &&
        p.window === 'per_call' &&
        metricMatches(p, input.resource, input.metric),
    );
    if (candidates.length === 0) {
      return;
    }

    const matched = this.matchPoliciesForChain(
      candidates,
      input.billing,
      input.actorScopeType,
    );
    for (const item of matched) {
      if (item.policy.mode !== 'hard') {
        continue;
      }
      const limit = effectivePolicyLimitFemto(item.policy, nowMs);
      if (input.value > limit) {
        const isOwnScope = isOwnQuotaScope(
          item.effectiveScopeType,
          item.effectiveScopeId,
          input.billing.subjectId,
        );
        const rawDetails = {
          scopeType: item.effectiveScopeType,
          scopeId: item.effectiveScopeId,
          resource: input.resource,
          metric: input.metric,
          window: 'per_call' as const,
          effectiveLimit: limit.toString(),
          settled: input.value.toString(),
          held: '0',
          available: '0',
          resetsAt: 'never',
          parentHealth: 'healthy' as const,
          retryable: false as const,
          recoveryActions,
        };
        throw new ErrorEnvelopeError(
          createQuotaExceededEnvelope(redactQuotaDetailsForCaller(rawDetails, isOwnScope)),
        );
      }
    }
  }

  /** Class-D stateless per-call sanity bound check. */
  checkPerCallLimit(input: PerCallLimitCheckInput): PerCallLimitCheckResult {
    return {
      allowed: input.value <= input.limit,
      value: input.value.toString(),
      limit: input.limit.toString(),
    };
  }

  /**
   * Read-only caller quota status (`0` reservations created).
   * Returns numeric fields strictly for the caller's own scope and redacted
   * qualitative `parentHealth` for ancestor company/project ceilings.
   */
  async getCallerStatus(input: {
    billing: BillingContext;
    resource?: QuotaResource;
    nowMs?: number;
  }): Promise<CallerQuotaStatus> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();
    const items: CallerQuotaStatusItem[] = [];
    let worstParentHealth: ParentQuotaHealth = 'healthy';

    const elevate = (next: ParentQuotaHealth) => {
      if (next === 'exhausted' || (next === 'approaching' && worstParentHealth === 'healthy')) {
        worstParentHealth = next;
      }
    };

    const allPolicies = (
      await this.docs.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
        installationId: input.billing.installationId,
      })
    ).filter(
      (p) =>
        p.archivedAtMs === undefined &&
        (input.resource === undefined ||
          p.resource === input.resource ||
          (p.metric === 'ai.cost_nano_usd' &&
            (input.resource === 'llm' || input.resource === 'embeddings'))),
    );

    const byMetric = new Map<QuotaMetric, QuotaPolicyRecord[]>();
    for (const p of allPolicies) {
      const list = byMetric.get(p.metric);
      if (list) {
        list.push(p);
      } else {
        byMetric.set(p.metric, [p]);
      }
    }

    const matchedEntries: MatchedPolicy[] = [];
    for (const policiesForMetric of byMetric.values()) {
      matchedEntries.push(...this.matchPoliciesForChain(policiesForMetric, input.billing));
    }

    for (const matched of matchedEntries) {
      const {
        policy,
        effectiveScopeType,
        effectiveScopeId,
        effectiveScopeKey,
      } = matched;
      const windowBucketKey = buildUtcWindowBucketKey(
        policy.window,
        nowMs,
        input.billing.executionId,
      );
      const balances = await this.docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
        scopeKey: effectiveScopeKey,
        metric: policy.metric,
        windowBucketKey,
      });
      const latest = balances.reduce<QuotaBalanceRecord | null>(
        (best, b) => (!best || b.resetGeneration > best.resetGeneration ? b : best),
        null,
      );
      const settledNano = latest ? parseBigIntString(latest.settledNano, 'settledNano') : 0n;
      const carryFemto = latest
        ? parseBigIntString(latest.fractionalCarryFemto, 'fractionalCarryFemto')
        : 0n;
      const heldFemto = latest ? parseBigIntString(latest.heldFemto, 'heldFemto') : 0n;
      const debtFemto = latest
        ? parseBigIntString(latest.providerMismatchDebtFemto, 'providerMismatchDebtFemto')
        : 0n;

      const scale = policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
      const limitFemto = effectivePolicyLimitFemto(policy, nowMs);
      const committedFemto =
        settledNano * scale + carryFemto + heldFemto + debtFemto;
      const availableFemto =
        limitFemto > committedFemto ? limitFemto - committedFemto : 0n;

      const isOwnScope =
        input.billing.mode === 'local' ||
        isOwnQuotaScope(
          effectiveScopeType,
          effectiveScopeId,
          input.billing.subjectId,
        );

      if (!isOwnScope) {
        elevate(computeParentHealth(limitFemto, committedFemto, availableFemto));
        continue;
      }

      const effectiveLimitNano =
        policy.metric === 'ai.cost_nano_usd' ? floorFemtoToNano(limitFemto) : limitFemto;
      const policyOverageNano =
        settledNano > effectiveLimitNano ? settledNano - effectiveLimitNano : 0n;
      const percentUsed =
        limitFemto > 0n ? Math.min(100, Number((committedFemto * 100n) / limitFemto)) : 100;

      items.push({
        scopeType: effectiveScopeType,
        scopeId: effectiveScopeId,
        resource: policy.resource,
        metric: policy.metric,
        window: policy.window,
        mode: policy.mode,
        effectiveLimit: formatAmountForDetails(limitFemto, policy.metric),
        settled: formatAmountForDetails(settledNano * scale + carryFemto, policy.metric),
        held: formatHeldForDetails(heldFemto, policy.metric),
        available: formatAmountForDetails(availableFemto, policy.metric),
        providerMismatchDebt: formatHeldForDetails(debtFemto, policy.metric),
        policyOverage: policyOverageNano.toString(),
        percentUsed,
        resetsAt: getNextUtcResetIso(policy.window, nowMs),
      });
    }

    return {
      items,
      parentHealth: worstParentHealth,
      ...(this.volatileKv ? { volatileKvWarning: true } : {}),
      evaluatedAtMs: nowMs,
    };
  }

  /**
   * Durable gauge object write (`quota_gauge_objects`).
   * Runs inside `input.tx` when provided (for pre-commit `sameDb` transactions)
   * or in a fresh transaction otherwise.
   *
   * - Positive delta checks all matching `window === 'gauge'` hard policies and
   *   throws `KB_QUOTA_EXCEEDED` before commit if any limit would be exceeded.
   * - Negative delta credits recorded allocation balances (clamped `>= 0n`).
   * - `newSizeCanonical === 0n` deletes the object tracking row.
   */
  async applyGaugeObjectWrite(
    input: ApplyGaugeObjectWriteInput,
  ): Promise<ApplyGaugeObjectWriteResult> {
    if (input.newSizeCanonical < 0n) {
      throw new RangeError('newSizeCanonical must be non-negative');
    }
    if (!input.tx) {
      await this.ensureCollections();
    }
    const nowMs = input.nowMs ?? this.now();
    const gaugeObjectId = buildGaugeObjectId(
      input.billing.installationId,
      input.billing.tenantId,
      input.billing.projectId,
      input.resource,
      input.metric,
      input.objectKey,
    );

    const run = async (tx: IDocumentTransaction): Promise<ApplyGaugeObjectWriteResult> => {
      const existing = (
        await tx.find<QuotaGaugeObjectRecord>(QUOTA_COLLECTIONS.gaugeObjects, {
          gaugeObjectId,
        })
      )[0];
      const prevSize = existing
        ? parseBigIntString(existing.sizeCanonical, 'sizeCanonical')
        : 0n;
      const delta = input.newSizeCanonical - prevSize;

      if (delta === 0n) {
        if (input.newSizeCanonical === 0n && existing) {
          await tx.deleteById(QUOTA_COLLECTIONS.gaugeObjects, existing.id);
        }
        return {
          gaugeObjectId,
          previousSizeCanonical: prevSize,
          newSizeCanonical: input.newSizeCanonical,
          deltaCanonical: 0n,
          allocations: existing ? [...existing.allocations] : [],
        };
      }

      if (delta > 0n) {
        const matchedPolicies = (
          await this.resolveMatchingPolicies(
            tx,
            input.billing,
            input.resource,
            input.metric,
            toActorScopeType(input.actorScopeType),
          )
        ).filter((m) => m.policy.window === 'gauge');

        const windowBucketKey = buildUtcWindowBucketKey('gauge', nowMs);
        const prepared: Array<{
          matched: MatchedPolicy;
          balance: QuotaBalanceRecord;
          nextSettled: bigint;
          deltaScaled: bigint;
        }> = [];

        for (const matched of matchedPolicies) {
          const {
            policy,
            effectiveScopeType,
            effectiveScopeId,
            effectiveScopeKey,
            effectiveProjectId,
          } = matched;
          const balance = await this.getOrCreateActiveBalance(tx, policy, windowBucketKey, {
            scopeType: effectiveScopeType,
            scopeId: effectiveScopeId,
            scopeKey: effectiveScopeKey,
            projectId: effectiveProjectId,
          });
          const scale = policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
          const settled = parseBigIntString(balance.settledNano, 'settledNano');
          const carry = parseBigIntString(balance.fractionalCarryFemto, 'fractionalCarryFemto');
          const held = parseBigIntString(balance.heldFemto, 'heldFemto');
          const debt = parseBigIntString(
            balance.providerMismatchDebtFemto,
            'providerMismatchDebtFemto',
          );
          const limitFemto = effectivePolicyLimitFemto(policy, nowMs);
          const committed = settled * scale + carry + held + debt;
          const available = limitFemto > committed ? limitFemto - committed : 0n;
          const deltaScaled = delta * scale;

          if (policy.mode === 'hard' && available < deltaScaled) {
            const isOwnScope = isOwnQuotaScope(effectiveScopeType, effectiveScopeId);
            const rawDetails = {
              scopeType: effectiveScopeType,
              scopeId: effectiveScopeId,
              resource: input.resource,
              metric: input.metric,
              window: policy.window,
              effectiveLimit: formatAmountForDetails(limitFemto, input.metric),
              settled: formatAmountForDetails(settled * scale + carry, input.metric),
              held: formatHeldForDetails(held, input.metric),
              available: formatAmountForDetails(available, input.metric),
              resetsAt: getNextUtcResetIso(policy.window, nowMs),
              parentHealth: computeParentHealth(limitFemto, committed, available),
              retryable: false as const,
              recoveryActions: ['delete_unused_objects', 'request_boost', 'reduce_request_size'],
            };
            throw new ErrorEnvelopeError(
              createQuotaExceededEnvelope(redactQuotaDetailsForCaller(rawDetails, isOwnScope)),
            );
          }

          prepared.push({
            matched,
            balance,
            nextSettled: settled + delta,
            deltaScaled,
          });
        }

        const allocByBalanceId = new Map<string, QuotaGaugeObjectAllocation>();
        for (const alloc of existing?.allocations ?? []) {
          allocByBalanceId.set(alloc.balanceId, { ...alloc });
        }

        for (const entry of prepared) {
          const event = await this.appendLedgerEvent(tx, {
            type: 'adjust',
            installationId: input.billing.installationId,
            tenantId: input.billing.tenantId,
            projectId: input.billing.projectId,
            scopeKey: entry.balance.scopeKey,
            resource: input.resource,
            metric: input.metric,
            windowBucketKey,
            resetGeneration: entry.balance.resetGeneration,
            policyId: entry.matched.policy.policyId,
            amountFemto: entry.deltaScaled.toString(),
            actorId: input.billing.subjectId,
            reason: 'gauge_object_write',
            occurredAtMs: nowMs,
          });
          await tx.updateById<QuotaBalanceRecord>(
            QUOTA_COLLECTIONS.balances,
            entry.balance.id,
            {
              $set: {
                settledNano: entry.nextSettled.toString(),
                monotonicSeq: event.monotonicSeq,
                revision: (entry.balance.revision ?? 0) + 1,
              },
            },
          );
          const prevAlloc = allocByBalanceId.get(entry.balance.balanceId);
          const prevAllocAmt = prevAlloc
            ? parseBigIntString(prevAlloc.amountCanonical, 'amountCanonical')
            : 0n;
          allocByBalanceId.set(entry.balance.balanceId, {
            balanceId: entry.balance.balanceId,
            policyId: entry.matched.policy.policyId,
            scopeType: entry.matched.effectiveScopeType,
            scopeId: entry.matched.effectiveScopeId,
            scopeKey: entry.matched.effectiveScopeKey,
            windowBucketKey,
            resetGeneration: entry.balance.resetGeneration,
            amountCanonical: (prevAllocAmt + delta).toString(),
          });
        }

        const allocations = Array.from(allocByBalanceId.values());
        if (existing) {
          await tx.updateById<QuotaGaugeObjectRecord>(
            QUOTA_COLLECTIONS.gaugeObjects,
            existing.id,
            {
              $set: {
                sizeCanonical: input.newSizeCanonical.toString(),
                allocations,
                updatedAtMs: nowMs,
              },
            },
          );
        } else {
          await tx.insertOne<QuotaGaugeObjectRecord>(QUOTA_COLLECTIONS.gaugeObjects, {
            gaugeObjectId,
            installationId: input.billing.installationId,
            tenantId: input.billing.tenantId,
            projectId: input.billing.projectId,
            resource: input.resource,
            metric: input.metric,
            objectKey: input.objectKey,
            sizeCanonical: input.newSizeCanonical.toString(),
            allocations,
            updatedAtMs: nowMs,
          });
        }

        return {
          gaugeObjectId,
          previousSizeCanonical: prevSize,
          newSizeCanonical: input.newSizeCanonical,
          deltaCanonical: delta,
          allocations,
        };
      }

      // Negative delta: shrink object and credit recorded allocation balances (clamped >= 0n).
      const reduction = -delta;
      const nextAllocations: QuotaGaugeObjectAllocation[] = [];
      for (const alloc of existing?.allocations ?? []) {
        const recorded = parseBigIntString(alloc.amountCanonical, 'amountCanonical');
        const credit = reduction <= recorded ? reduction : recorded;
        const remaining = recorded - credit;
        const balance = (
          await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
            balanceId: alloc.balanceId,
          })
        )[0];
        if (balance && credit > 0n) {
          const scale = input.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
          const prevSettled = parseBigIntString(balance.settledNano, 'settledNano');
          const nextSettled = prevSettled > credit ? prevSettled - credit : 0n;
          const event = await this.appendLedgerEvent(tx, {
            type: 'adjust',
            installationId: input.billing.installationId,
            tenantId: input.billing.tenantId,
            projectId: input.billing.projectId,
            scopeKey: alloc.scopeKey,
            resource: input.resource,
            metric: input.metric,
            windowBucketKey: alloc.windowBucketKey,
            resetGeneration: alloc.resetGeneration,
            policyId: alloc.policyId,
            amountFemto: (-(credit * scale)).toString(),
            actorId: input.billing.subjectId,
            reason: 'gauge_object_shrink',
            occurredAtMs: nowMs,
          });
          await tx.updateById<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, balance.id, {
            $set: {
              settledNano: nextSettled.toString(),
              monotonicSeq: event.monotonicSeq,
              revision: (balance.revision ?? 0) + 1,
            },
          });
        }
        if (remaining > 0n && input.newSizeCanonical > 0n) {
          nextAllocations.push({
            ...alloc,
            amountCanonical: remaining.toString(),
          });
        }
      }

      if (existing) {
        if (input.newSizeCanonical === 0n) {
          await tx.deleteById(QUOTA_COLLECTIONS.gaugeObjects, existing.id);
        } else {
          await tx.updateById<QuotaGaugeObjectRecord>(
            QUOTA_COLLECTIONS.gaugeObjects,
            existing.id,
            {
              $set: {
                sizeCanonical: input.newSizeCanonical.toString(),
                allocations: nextAllocations,
                updatedAtMs: nowMs,
              },
            },
          );
        }
      }

      return {
        gaugeObjectId,
        previousSizeCanonical: prevSize,
        newSizeCanonical: input.newSizeCanonical,
        deltaCanonical: delta,
        allocations: input.newSizeCanonical === 0n ? [] : nextAllocations,
      };
    };

    return input.tx ? run(input.tx) : this.docs.transaction(run);
  }

  /**
   * Non-blocking durable gauge object deletion credit.
   * Reads `quota_gauge_objects`, credits each recorded allocation balance
   * (clamped `>= 0n`), deletes the tracking row, and appends a credit event.
   * Safe across restarts and separate processes.
   */
  async creditGaugeObjectDelete(
    input: CreditGaugeObjectDeleteInput,
  ): Promise<CreditGaugeObjectDeleteResult> {
    if (!input.tx) {
      await this.ensureCollections();
    }
    const nowMs = input.nowMs ?? this.now();
    const gaugeObjectId = buildGaugeObjectId(
      input.installationId,
      input.tenantId,
      input.projectId,
      input.resource,
      input.metric,
      input.objectKey,
    );

    const run = async (tx: IDocumentTransaction): Promise<CreditGaugeObjectDeleteResult> => {
      const existing = (
        await tx.find<QuotaGaugeObjectRecord>(QUOTA_COLLECTIONS.gaugeObjects, {
          gaugeObjectId,
        })
      )[0];
      if (!existing) {
        return {
          deleted: false,
          gaugeObjectId,
          creditedCanonical: 0n,
        };
      }

      const scale = input.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
      for (const alloc of existing.allocations) {
        const credit = parseBigIntString(alloc.amountCanonical, 'amountCanonical');
        if (credit <= 0n) {
          continue;
        }
        const balance = (
          await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
            balanceId: alloc.balanceId,
          })
        )[0];
        if (!balance) {
          continue;
        }
        const prevSettled = parseBigIntString(balance.settledNano, 'settledNano');
        const nextSettled = prevSettled > credit ? prevSettled - credit : 0n;
        const event = await this.appendLedgerEvent(tx, {
          type: 'adjust',
          installationId: input.installationId,
          tenantId: input.tenantId,
          projectId: input.projectId,
          scopeKey: alloc.scopeKey,
          resource: input.resource,
          metric: input.metric,
          windowBucketKey: alloc.windowBucketKey,
          resetGeneration: alloc.resetGeneration,
          policyId: alloc.policyId,
          amountFemto: (-(credit * scale)).toString(),
          reason: input.reason ?? 'gauge_object_delete',
          occurredAtMs: nowMs,
        });
        await tx.updateById<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, balance.id, {
          $set: {
            settledNano: nextSettled.toString(),
            monotonicSeq: event.monotonicSeq,
            revision: (balance.revision ?? 0) + 1,
          },
        });
      }

      await tx.deleteById(QUOTA_COLLECTIONS.gaugeObjects, existing.id);
      return {
        deleted: true,
        gaugeObjectId,
        creditedCanonical: parseBigIntString(existing.sizeCanonical, 'sizeCanonical'),
      };
    };

    return input.tx ? run(input.tx) : this.docs.transaction(run);
  }

  /**
   * Pre-commit flow enforcement inside an existing `IDocumentTransaction`
   * (e.g., `documentDatabase.write_ops` in the same SQLite database).
   * Throws `KB_QUOTA_EXCEEDED` before commit if any matching `hard` policy
   * would be exceeded, causing the caller's transaction to roll back cleanly.
   */
  async admitFlowInTx(
    tx: IDocumentTransaction,
    input: AdmitFlowInTxInput,
  ): Promise<AdmitFlowInTxResult> {
    if (input.amountCanonical < 0n) {
      throw new RangeError('amountCanonical must be non-negative');
    }
    const nowMs = input.nowMs ?? this.now();
    const matchedPolicies = (
      await this.resolveMatchingPolicies(
        tx,
        input.billing,
        input.resource,
        input.metric,
        toActorScopeType(input.actorScopeType),
      )
    ).filter((m) => m.policy.window !== 'gauge' && m.policy.window !== 'per_call');

    const prepared: Array<{
      matched: MatchedPolicy;
      balance: QuotaBalanceRecord;
      nextSettledNano: bigint;
      nextCarryFemto: bigint;
      amountScaled: bigint;
      windowBucketKey: string;
    }> = [];
    const warnings: AdmitFlowInTxResult['warnings'] = [];

    for (const matched of matchedPolicies) {
      const {
        policy,
        effectiveScopeType,
        effectiveScopeId,
        effectiveScopeKey,
        effectiveProjectId,
      } = matched;
      const windowBucketKey = buildUtcWindowBucketKey(
        policy.window,
        nowMs,
        input.billing.executionId,
      );
      const balance = await this.getOrCreateActiveBalance(tx, policy, windowBucketKey, {
        scopeType: effectiveScopeType,
        scopeId: effectiveScopeId,
        scopeKey: effectiveScopeKey,
        projectId: effectiveProjectId,
      });
      const scale = policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
      const settledNano = parseBigIntString(balance.settledNano, 'settledNano');
      const carryFemto = parseBigIntString(balance.fractionalCarryFemto, 'fractionalCarryFemto');
      const heldFemto = parseBigIntString(balance.heldFemto, 'heldFemto');
      const debtFemto = parseBigIntString(
        balance.providerMismatchDebtFemto,
        'providerMismatchDebtFemto',
      );
      const limitFemto = effectivePolicyLimitFemto(policy, nowMs);
      const committedFemto = settledNano * scale + carryFemto + heldFemto + debtFemto;
      const availableFemto = limitFemto > committedFemto ? limitFemto - committedFemto : 0n;
      const amountScaled = input.amountCanonical * scale;

      if (policy.mode === 'hard' && availableFemto < amountScaled) {
        const isOwnScope = isOwnQuotaScope(effectiveScopeType, effectiveScopeId);
        const rawDetails = {
          scopeType: effectiveScopeType,
          scopeId: effectiveScopeId,
          resource: input.resource,
          metric: input.metric,
          window: policy.window,
          effectiveLimit: formatAmountForDetails(limitFemto, input.metric),
          settled: formatAmountForDetails(settledNano * scale + carryFemto, input.metric),
          held: formatHeldForDetails(heldFemto, input.metric),
          available: formatAmountForDetails(availableFemto, input.metric),
          resetsAt: getNextUtcResetIso(policy.window, nowMs),
          parentHealth: computeParentHealth(limitFemto, committedFemto, availableFemto),
          retryable: false as const,
          recoveryActions: ['wait_for_reset', 'request_boost', 'reduce_request_size'],
        };
        throw new ErrorEnvelopeError(
          createQuotaExceededEnvelope(redactQuotaDetailsForCaller(rawDetails, isOwnScope)),
        );
      }

      if (policy.mode === 'warn' && availableFemto < amountScaled) {
        warnings.push({
          policyId: policy.policyId,
          scopeType: effectiveScopeType,
          scopeKey: effectiveScopeKey,
          metric: policy.metric,
          policyOverageCanonical: (amountScaled - availableFemto) / scale,
        });
      }

      let nextSettledNano: bigint;
      let nextCarryFemto: bigint;
      if (policy.metric === 'ai.cost_nano_usd') {
        const divided = euclideanDivideFemtoToNano(
          settledNano * FEMTO_PER_NANO + carryFemto + amountScaled,
        );
        nextSettledNano = divided.nano;
        nextCarryFemto = divided.carryFemto;
      } else {
        nextSettledNano = settledNano + input.amountCanonical;
        nextCarryFemto = carryFemto;
      }

      prepared.push({
        matched,
        balance,
        nextSettledNano,
        nextCarryFemto,
        amountScaled,
        windowBucketKey,
      });
    }

    for (const entry of prepared) {
      const event = await this.appendLedgerEvent(tx, {
        type: 'settle',
        installationId: input.billing.installationId,
        tenantId: input.billing.tenantId,
        projectId: input.billing.projectId,
        scopeKey: entry.balance.scopeKey,
        resource: input.resource,
        metric: input.metric,
        windowBucketKey: entry.windowBucketKey,
        resetGeneration: entry.balance.resetGeneration,
        policyId: entry.matched.policy.policyId,
        amountFemto: entry.amountScaled.toString(),
        actorId: input.billing.subjectId,
        reason: 'flow_in_tx',
        occurredAtMs: nowMs,
      });
      await tx.updateById<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, entry.balance.id, {
        $set: {
          settledNano: entry.nextSettledNano.toString(),
          fractionalCarryFemto: entry.nextCarryFemto.toString(),
          monotonicSeq: event.monotonicSeq,
          revision: (entry.balance.revision ?? 0) + 1,
        },
      });
    }

    return {
      admitted: true,
      matchedPolicies: matchedPolicies.length,
      warnings,
    };
  }

  /**
   * Reconcile gauge balances against either explicit adapter measurements or
   * the authoritative sums stored in `quota_gauge_objects`.
   */
  async reconcileGauges(input: ReconcileGaugesInput): Promise<ReconcileGaugesResult> {
    await this.ensureCollections();
    const nowMs = input.nowMs ?? this.now();

    return this.docs.transaction(async (tx) => {
      const baseFilter: Record<string, string> = {
        installationId: input.installationId,
        tenantId: input.tenantId,
      };
      if (input.projectId !== undefined) {
        baseFilter.projectId = input.projectId;
      }

      const reconciled: ReconcileGaugesItem[] = [];

      const selectActiveGaugeBalances = (rows: QuotaBalanceRecord[]): QuotaBalanceRecord[] => {
        const latestByKey = new Map<string, QuotaBalanceRecord>();
        for (const row of rows) {
          const k = `${row.scopeKey}|${row.metric}`;
          const prev = latestByKey.get(k);
          if (!prev || row.resetGeneration > prev.resetGeneration) {
            latestByKey.set(k, row);
          }
        }
        return Array.from(latestByKey.values());
      };

      const applyReconcile = async (
        balance: QuotaBalanceRecord,
        actualCanonical: bigint,
      ): Promise<void> => {
        if (actualCanonical < 0n) {
          throw new RangeError('actualCanonical must be non-negative');
        }
        const previousCanonical = parseBigIntString(balance.settledNano, 'settledNano');
        const deltaCanonical = actualCanonical - previousCanonical;
        if (deltaCanonical !== 0n) {
          const scale = balance.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
          const event = await this.appendLedgerEvent(tx, {
            type: 'adjust',
            installationId: balance.installationId,
            tenantId: balance.tenantId,
            projectId: balance.projectId,
            scopeKey: balance.scopeKey,
            resource: balance.resource,
            metric: balance.metric,
            windowBucketKey: balance.windowBucketKey,
            resetGeneration: balance.resetGeneration,
            amountFemto: (deltaCanonical * scale).toString(),
            actorId: input.actorId,
            reason: 'gauge_reconciliation',
            occurredAtMs: nowMs,
          });
          await tx.updateById<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, balance.id, {
            $set: {
              settledNano: actualCanonical.toString(),
              monotonicSeq: event.monotonicSeq,
              revision: (balance.revision ?? 0) + 1,
            },
          });
        }
        reconciled.push({
          balanceId: balance.balanceId,
          scopeKey: balance.scopeKey,
          resource: balance.resource,
          metric: balance.metric,
          previousCanonical,
          actualCanonical,
          deltaCanonical,
        });
      };

      if (input.measurements !== undefined) {
        for (const m of input.measurements) {
          const filter: Record<string, string> = {
            ...baseFilter,
            resource: m.resource,
            metric: m.metric,
            windowBucketKey: 'gauge',
          };
          if (m.scopeKey !== undefined) {
            filter.scopeKey = m.scopeKey;
          }
          const rows = await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, filter);
          for (const balance of selectActiveGaugeBalances(rows)) {
            await applyReconcile(balance, m.actualCanonical);
          }
        }
      } else {
        const objects = await tx.find<QuotaGaugeObjectRecord>(
          QUOTA_COLLECTIONS.gaugeObjects,
          baseFilter,
        );
        const sumsByBalanceId = new Map<string, bigint>();
        for (const obj of objects) {
          for (const alloc of obj.allocations) {
            const amt = parseBigIntString(alloc.amountCanonical, 'amountCanonical');
            sumsByBalanceId.set(
              alloc.balanceId,
              (sumsByBalanceId.get(alloc.balanceId) ?? 0n) + amt,
            );
          }
        }
        const rows = await tx.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
          ...baseFilter,
          windowBucketKey: 'gauge',
        });
        for (const balance of selectActiveGaugeBalances(rows)) {
          const actualCanonical = sumsByBalanceId.get(balance.balanceId) ?? 0n;
          await applyReconcile(balance, actualCanonical);
        }
      }

      return {
        reconciled,
        evaluatedAtMs: nowMs,
      };
    });
  }

  /**
   * Append a quota policy mutation audit log inside the caller's transaction
   * (`PLATFORM_AUDIT_COLLECTION`).
   */
  async recordPolicyMutationAudit(
    tx: IDocumentTransaction,
    input: PolicyMutationAuditInput,
  ): Promise<void> {
    const occurredAt = input.nowMs ?? this.now();
    const eventId = randomUUID();
    await tx.insertOne(PLATFORM_AUDIT_COLLECTION, {
      logId: eventId,
      timestamp: occurredAt,
      level: 'info',
      message: input.action,
      source: 'quota-governance',
      eventId,
      occurredAt,
      tenantId: input.tenantId,
      fields: {
        eventId,
        origin: 'platform',
        event: input.action,
        outcome: 'success',
        tenantId: input.tenantId,
        actorType: 'user',
        actorId: input.actorId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.policyId ? { targetId: input.policyId } : {}),
        ...(input.details ? { details: input.details } : {}),
      },
    });
  }
}
