/**
 * @module @kb-labs/gateway-app/quotas/routes
 *
 * Hierarchical adapter quota governance HTTP routes (ADR-0076 Rev 10 §6-§8):
 * - Installation & Tenant Admin (`/api/v1/admin/quotas/*`)
 * - Project Admin & Boost Workflows (`/api/v1/projects/:projectId/quotas/*`)
 * - Storage Breakdown & Prefix Cleanup (`/api/v1/projects/:projectId/quotas/storage-*`)
 * - Caller Self Status (`/api/v1/account/quotas`)
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  type AuthenticatedPrincipal,
} from '@kb-labs/core-contracts';
import {
  FEMTO_PER_NANO,
  PLATFORM_AUDIT_COLLECTION,
  QUOTA_COLLECTIONS,
  QUOTA_PRESETS,
  PricingCatalogService,
  QuotaGovernanceEngine,
  buildScopeKey,
  buildUtcWindowBucketKey,
  ceilFemtoToNano,
  createErrorEnvelope,
  floorFemtoToNano,
  getNextUtcResetIso,
  isQuotaExceededError,
  normalizeScopeCoordinate,
  parseBigIntString,
  parseExactDecimalToFemtoUsd,
  type DeletePricingMode,
  type ILogger,
  type ParentQuotaHealth,
  type PlatformAuditStore,
  type PricingResource,
  type QuotaBalanceRecord,
  type QuotaBoostRequestRecord,
  type QuotaIncidentRecord,
  type QuotaMetric,
  type QuotaMode,
  type QuotaPolicyRecord,
  type QuotaPolicyRevisionRecord,
  type QuotaPresetId,
  type QuotaResource,
  type QuotaScopeType,
  type QuotaUnpricedModelPolicy,
  type QuotaUsageReceiptRecord,
  type QuotaWindow,
  type SerializedPricingRatesPer1MUsd,
} from '@kb-labs/core-platform';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
  IKVStore,
} from '@kb-labs/core-platform/adapters';
import {
  GatewayAuthError,
  evaluateStorageCleanupAccess,
  hasHumanAssurance,
  isInstallationOperator,
  isValidProjectId,
  requireInstallationOperator,
  verifyCsrfToken,
  type IPolicyDecisionPoint,
  type InstallationOperatorCandidate,
  type PlatformAppsStore,
  type UnifiedPolicyDecisionPoint,
} from '@kb-labs/gateway-auth';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { sendAuthError } from '../auth/error-response.js';
import { authContextToPrincipal } from '../auth/session-assurance.js';
import { COOKIE_ACCESS, COOKIE_CSRF } from '../auth/user-cookies.js';
import { buildGatewayBillingContext } from '../llm/budget-guard.js';
import type { QuotaAlertOutboxWorker } from './alert-outbox-worker.js';

// ═══════════════════════════════════════════════════════════════════════════
// CONSTANTS & TYPES
// ═══════════════════════════════════════════════════════════════════════════

const VALID_SCOPE_TYPES: ReadonlySet<QuotaScopeType> = new Set([
  'installation',
  'tenant',
  'project_default',
  'project',
  'user_default',
  'user',
  'automation',
  'app',
]);

const PROJECT_ADMIN_MUTABLE_SCOPES: ReadonlySet<QuotaScopeType> = new Set([
  'user',
  'automation',
  'app',
]);

const VALID_RESOURCES: ReadonlySet<QuotaResource> = new Set([
  'llm',
  'embeddings',
  'vectorStore',
  'storage',
  'runtime.fs',
  'documentDatabase',
  'kvStore',
  'notifier',
  'eventBus',
  'cache',
]);

const VALID_METRICS: ReadonlySet<QuotaMetric> = new Set([
  'ai.cost_nano_usd',
  'llm.tokens',
  'llm.rpm',
  'llm.max_tokens_per_request',
  'embeddings.tokens',
  'embeddings.rpm',
  'embeddings.max_batch_items',
  'vectorStore.stored_vectors',
  'vectorStore.write_ops',
  'vectorStore.write_ops_per_min',
  'vectorStore.max_upsert_batch',
  'storage.stored_bytes',
  'storage.write_bytes',
  'storage.max_object_bytes',
  'fs.run_write_bytes',
  'fs.max_single_write_bytes',
  'documentDatabase.stored_bytes',
  'documentDatabase.write_ops',
  'documentDatabase.write_ops_per_min',
  'documentDatabase.max_doc_bytes',
  'kvStore.stored_bytes',
  'kvStore.write_ops',
  'kvStore.write_ops_per_min',
  'kvStore.max_value_bytes',
  'notifier.deliveries',
  'eventBus.publishes_per_min',
  'eventBus.max_payload_bytes',
  'cache.max_value_bytes',
]);

const VALID_WINDOWS: ReadonlySet<QuotaWindow> = new Set([
  'minute',
  'hour',
  'day',
  'calendar_month',
  'per_call',
  'per_execution',
  'gauge',
]);

const VALID_MODES: ReadonlySet<QuotaMode> = new Set(['hard', 'warn']);

const VALID_UNPRICED_POLICIES: ReadonlySet<QuotaUnpricedModelPolicy> = new Set([
  'deny',
  'configured_max_rate',
]);

const VALID_BACKTEST_WINDOWS: ReadonlySet<QuotaWindow> = new Set([
  'minute',
  'hour',
  'day',
  'calendar_month',
]);

const PRESET_IDS: ReadonlySet<QuotaPresetId> = new Set([
  'monitor-only',
  'balanced-team',
  'strict-sandbox',
]);

const DEFAULT_RECEIPTS_LIMIT = 50;
const MAX_RECEIPTS_LIMIT = 200;
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;

export interface QuotaPolicySnapshotDoc extends QuotaPolicyRevisionRecord {
  snapshotPolicies?: QuotaPolicyRecord[];
  latestSnapshotRevision?: number;
}

export interface QuotaBoostRequestDoc extends QuotaBoostRequestRecord {
  windowBucketKey: string;
  coalescedCount?: number;
  requesterIds?: string[];
}

export interface StorageBreakdownPrefix {
  readonly prefix: string;
  readonly objectCount: number;
  readonly bytes: string;
}

export interface StorageBreakdownResult {
  readonly prefixes: StorageBreakdownPrefix[];
  readonly totalBytes: string;
}

export interface StorageDeleteResult {
  readonly deletedPrefixes: string[];
  readonly reclaimedBytes: string;
}

export interface QuotaRoutesDeps {
  readonly authEnabled: boolean;
  readonly multiTenant?: boolean;
  readonly installationId?: string;
  readonly installationOperatorIds?: readonly string[];
  readonly bootstrapTenantId?: string;
  readonly docs?: IDocumentDatabase;
  readonly kv?: IKVStore;
  readonly quotaEngine?: QuotaGovernanceEngine;
  readonly pricingCatalog?: PricingCatalogService;
  readonly pdp?: IPolicyDecisionPoint | UnifiedPolicyDecisionPoint;
  readonly authAudit?: PlatformAuditStore;
  readonly platformApps?: PlatformAppsStore;
  readonly storageBreakdownProvider?: (input: {
    tenantId: string;
    projectId: string;
    prefix?: string;
  }) => Promise<StorageBreakdownResult>;
  readonly storageDeletePrefixes?: (input: {
    tenantId: string;
    projectId: string;
    prefixes: readonly string[];
    actorId: string;
  }) => Promise<StorageDeleteResult>;
  readonly alertOutboxWorker?: QuotaAlertOutboxWorker;
  readonly logger?: ILogger;
  readonly now?: () => number;
  readonly volatileKv?: boolean;
}

export interface ParsedQuotaEntry {
  readonly resource: QuotaResource;
  readonly metric: QuotaMetric;
  readonly window: QuotaWindow;
  readonly mode: QuotaMode;
  readonly limitCanonical: string;
  readonly thresholdsPct: number[];
  readonly unpricedModelPolicy: QuotaUnpricedModelPolicy;
  readonly maxFallbackRatePer1MUsd?: string;
}

export interface ParsedQuotaPolicyInput extends ParsedQuotaEntry {
  readonly scopeType: QuotaScopeType;
  readonly scopeId: string;
  readonly projectId: string;
}

export interface AppQuotaSummaryItem {
  readonly policyId: string;
  readonly resource: QuotaResource;
  readonly metric: QuotaMetric;
  readonly window: QuotaWindow;
  readonly mode: QuotaMode;
  readonly effectiveLimit: string;
  readonly settled: string;
  readonly held: string;
  readonly available: string;
  readonly percentUsed: number;
  readonly resetsAt: string;
}

export interface AppQuotaSummary {
  readonly caps: AppQuotaSummaryItem[];
  readonly parentHealth: ParentQuotaHealth;
}

// ═══════════════════════════════════════════════════════════════════════════
// SHARED PURE HELPERS (also reused by POST/GET /auth/apps)
// ═══════════════════════════════════════════════════════════════════════════

export function parseQuotaLimitCanonical(
  metric: QuotaMetric,
  rawLimitCanonical: unknown,
  rawLimitUsd?: unknown,
): { ok: true; value: string } | { ok: false; message: string } {
  if (rawLimitUsd !== undefined) {
    if (metric !== 'ai.cost_nano_usd') {
      return { ok: false, message: 'limitUsd is only supported for metric "ai.cost_nano_usd".' };
    }
    if (typeof rawLimitUsd !== 'string' && typeof rawLimitUsd !== 'number') {
      return { ok: false, message: 'limitUsd must be a non-negative base-10 decimal string or number.' };
    }
    try {
      const femto = parseExactDecimalToFemtoUsd(rawLimitUsd, {
        maxFractionalDigits: 9,
        allowZero: true,
      });
      return { ok: true, value: (femto / FEMTO_PER_NANO).toString() };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Invalid limitUsd decimal value.',
      };
    }
  }

  if (typeof rawLimitCanonical !== 'string' || !/^\d+$/.test(rawLimitCanonical)) {
    return {
      ok: false,
      message: 'limitCanonical must be a non-negative base-10 integer string.',
    };
  }
  try {
    const parsed = parseBigIntString(rawLimitCanonical, 'limitCanonical');
    if (parsed < 0n) {
      return { ok: false, message: 'limitCanonical must be non-negative.' };
    }
    return { ok: true, value: parsed.toString() };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Invalid limitCanonical value.',
    };
  }
}

const METRIC_TO_RESOURCE: Readonly<Record<QuotaMetric, QuotaResource>> = {
  'ai.cost_nano_usd': 'llm',
  'llm.tokens': 'llm',
  'llm.rpm': 'llm',
  'llm.max_tokens_per_request': 'llm',
  'embeddings.tokens': 'embeddings',
  'embeddings.rpm': 'embeddings',
  'embeddings.max_batch_items': 'embeddings',
  'vectorStore.stored_vectors': 'vectorStore',
  'vectorStore.write_ops': 'vectorStore',
  'vectorStore.write_ops_per_min': 'vectorStore',
  'vectorStore.max_upsert_batch': 'vectorStore',
  'storage.stored_bytes': 'storage',
  'storage.write_bytes': 'storage',
  'storage.max_object_bytes': 'storage',
  'fs.run_write_bytes': 'runtime.fs',
  'fs.max_single_write_bytes': 'runtime.fs',
  'documentDatabase.stored_bytes': 'documentDatabase',
  'documentDatabase.write_ops': 'documentDatabase',
  'documentDatabase.write_ops_per_min': 'documentDatabase',
  'documentDatabase.max_doc_bytes': 'documentDatabase',
  'kvStore.stored_bytes': 'kvStore',
  'kvStore.write_ops': 'kvStore',
  'kvStore.write_ops_per_min': 'kvStore',
  'kvStore.max_value_bytes': 'kvStore',
  'notifier.deliveries': 'notifier',
  'eventBus.publishes_per_min': 'eventBus',
  'eventBus.max_payload_bytes': 'eventBus',
  'cache.max_value_bytes': 'cache',
};

export function parseQuotaEntryInput(
  raw: unknown,
): { ok: true; value: ParsedQuotaEntry } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'Quota entry must be an object.' };
  }
  const obj = raw as Record<string, unknown>;
  const metric = obj.metric;
  const window = obj.window;
  const mode = obj.mode ?? 'hard';

  if (typeof metric !== 'string' || !VALID_METRICS.has(metric as QuotaMetric)) {
    return { ok: false, message: `Invalid quota metric: "${String(metric)}".` };
  }
  const canonicalResource = METRIC_TO_RESOURCE[metric as QuotaMetric];
  const resource = obj.resource === undefined ? canonicalResource : obj.resource;
  if (typeof resource !== 'string' || !VALID_RESOURCES.has(resource as QuotaResource)) {
    return { ok: false, message: `Invalid quota resource: "${String(resource)}".` };
  }
  if (resource !== canonicalResource) {
    return {
      ok: false,
      message: `Quota resource "${resource}" does not match metric "${metric}" (expected "${canonicalResource}").`,
    };
  }
  if (typeof window !== 'string' || !VALID_WINDOWS.has(window as QuotaWindow)) {
    return { ok: false, message: `Invalid quota window: "${String(window)}".` };
  }
  if (typeof mode !== 'string' || !VALID_MODES.has(mode as QuotaMode)) {
    return { ok: false, message: `Invalid quota mode: "${String(mode)}".` };
  }

  const limit = parseQuotaLimitCanonical(
    metric as QuotaMetric,
    obj.limitCanonical,
    obj.limitUsd,
  );
  if (!limit.ok) {
    return limit;
  }

  let thresholdsPct = [80, 100];
  if (obj.thresholdsPct !== undefined) {
    if (
      !Array.isArray(obj.thresholdsPct) ||
      obj.thresholdsPct.some(
        (v) => typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 100,
      )
    ) {
      return { ok: false, message: 'thresholdsPct must be an array of numbers in (0, 100].' };
    }
    thresholdsPct = [...new Set(obj.thresholdsPct)].sort((a, b) => a - b);
  }

  const unpricedModelPolicy = obj.unpricedModelPolicy ?? 'deny';
  if (
    typeof unpricedModelPolicy !== 'string' ||
    !VALID_UNPRICED_POLICIES.has(unpricedModelPolicy as QuotaUnpricedModelPolicy)
  ) {
    return {
      ok: false,
      message: `Invalid unpricedModelPolicy: "${String(unpricedModelPolicy)}".`,
    };
  }

  let maxFallbackRatePer1MUsd: string | undefined;
  if (obj.maxFallbackRatePer1MUsd !== undefined) {
    if (typeof obj.maxFallbackRatePer1MUsd !== 'string') {
      return { ok: false, message: 'maxFallbackRatePer1MUsd must be a decimal string.' };
    }
    try {
      parseExactDecimalToFemtoUsd(obj.maxFallbackRatePer1MUsd, {
        maxFractionalDigits: 9,
        allowZero: false,
      });
      maxFallbackRatePer1MUsd = obj.maxFallbackRatePer1MUsd;
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Invalid maxFallbackRatePer1MUsd.',
      };
    }
  }

  if (
    mode === 'hard' &&
    unpricedModelPolicy === 'configured_max_rate' &&
    !maxFallbackRatePer1MUsd
  ) {
    return {
      ok: false,
      message: 'maxFallbackRatePer1MUsd is required when unpricedModelPolicy is "configured_max_rate".',
    };
  }

  return {
    ok: true,
    value: {
      resource: resource as QuotaResource,
      metric: metric as QuotaMetric,
      window: window as QuotaWindow,
      mode: mode as QuotaMode,
      limitCanonical: limit.value,
      thresholdsPct,
      unpricedModelPolicy: unpricedModelPolicy as QuotaUnpricedModelPolicy,
      ...(maxFallbackRatePer1MUsd !== undefined ? { maxFallbackRatePer1MUsd } : {}),
    },
  };
}

function parseQuotaPolicyBody(
  raw: unknown,
  fallbackProjectId?: string,
): { ok: true; value: ParsedQuotaPolicyInput } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'Request body must be an object.' };
  }
  const obj = raw as Record<string, unknown>;
  const scopeType = obj.scopeType;
  if (typeof scopeType !== 'string' || !VALID_SCOPE_TYPES.has(scopeType as QuotaScopeType)) {
    return { ok: false, message: `Invalid scopeType: "${String(scopeType)}".` };
  }
  const typedScope = scopeType as QuotaScopeType;
  const projectId =
    typeof obj.projectId === 'string' && obj.projectId.trim().length > 0
      ? obj.projectId.trim()
      : fallbackProjectId ??
        (typedScope === 'installation' ? '_all' : '_org');
  const scopeId =
    typeof obj.scopeId === 'string' && obj.scopeId.trim().length > 0
      ? obj.scopeId.trim()
      : typedScope === 'installation'
        ? '_all'
        : typedScope === 'project_default' || typedScope === 'user_default'
          ? '_default'
          : projectId;

  const entry = parseQuotaEntryInput(raw);
  if (!entry.ok) {
    return entry;
  }
  if (
    (typedScope === 'user' || typedScope === 'user_default') &&
    entry.value.metric === 'vectorStore.stored_vectors'
  ) {
    return {
      ok: false,
      message: 'Metric "vectorStore.stored_vectors" cannot be configured on per-user scopes.',
    };
  }
  return {
    ok: true,
    value: {
      ...entry.value,
      scopeType: typedScope,
      scopeId,
      projectId,
    },
  };
}

export async function writeQuotaAuditEvent(
  docs: IDocumentDatabase | undefined,
  input: {
    event: string;
    outcome: 'success' | 'denied';
    tenantId: string;
    actorId: string;
    actorType?: string;
    projectId?: string;
    targetType?: string;
    targetId?: string;
    details?: Record<string, unknown>;
    nowMs?: number;
  },
  tx?: IDocumentTransaction,
): Promise<void> {
  if (!docs) {
    return;
  }
  const occurredAt = input.nowMs ?? Date.now();
  const eventId = randomUUID();
  const doc: Omit<BaseDocument & Record<string, unknown>, 'id' | 'createdAt' | 'updatedAt'> = {
    logId: eventId,
    timestamp: occurredAt,
    level: input.outcome === 'denied' ? 'warn' : 'info',
    message: input.event,
    source: 'quota-governance',
    eventId,
    occurredAt,
    tenantId: input.tenantId,
    fields: {
      eventId,
      origin: 'platform',
      event: input.event,
      outcome: input.outcome,
      tenantId: input.tenantId,
      actorType: input.actorType ?? 'user',
      actorId: input.actorId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.targetType ? { targetType: input.targetType } : {}),
      ...(input.targetId ? { targetId: input.targetId } : {}),
      ...(input.details ? { details: input.details } : {}),
    },
  };
  if (tx) {
    await tx.insertOne(PLATFORM_AUDIT_COLLECTION, doc);
    return;
  }
  await docs.ensureCollection(PLATFORM_AUDIT_COLLECTION);
  await docs.insertOne(PLATFORM_AUDIT_COLLECTION, doc);
}

function effectiveLimitFemto(policy: QuotaPolicyRecord, nowMs: number): bigint {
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

function computeHealth(
  limitFemto: bigint,
  committedFemto: bigint,
  availableFemto: bigint,
): ParentQuotaHealth {
  if (limitFemto <= 0n || availableFemto <= 0n) {
    return 'exhausted';
  }
  const pct = Number((committedFemto * 100n) / limitFemto);
  if (pct >= 100) {
    return 'exhausted';
  }
  if (pct >= 80) {
    return 'approaching';
  }
  return 'healthy';
}

function formatScaledFloor(femto: bigint, metric: QuotaMetric): string {
  return metric === 'ai.cost_nano_usd' ? floorFemtoToNano(femto).toString() : femto.toString();
}

function formatScaledCeil(femto: bigint, metric: QuotaMetric): string {
  return metric === 'ai.cost_nano_usd' ? ceilFemtoToNano(femto).toString() : femto.toString();
}

/**
 * Compute live `quotaSummary` readout for an app card on `GET /auth/apps`.
 */
export async function computeAppQuotaSummaries(
  docs: IDocumentDatabase,
  installationId: string,
  tenantId: string,
  apps: ReadonlyArray<{ appId: string; projectId: string }>,
  nowMs: number = Date.now(),
): Promise<Map<string, AppQuotaSummary>> {
  const result = new Map<string, AppQuotaSummary>();
  if (apps.length === 0) {
    return result;
  }
  const policies = (
    await docs.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
      installationId,
      tenantId,
      scopeType: 'app',
    })
  ).filter((p) => p.archivedAtMs === undefined);

  const byAppId = new Map<string, QuotaPolicyRecord[]>();
  for (const p of policies) {
    const arr = byAppId.get(p.scopeId) ?? [];
    arr.push(p);
    byAppId.set(p.scopeId, arr);
  }

  for (const app of apps) {
    const appPolicies = byAppId.get(app.appId) ?? [];
    const caps: AppQuotaSummaryItem[] = [];
    let worstHealth: ParentQuotaHealth = 'healthy';
    for (const p of appPolicies) {
      const windowBucketKey = buildUtcWindowBucketKey(p.window, nowMs);
      const balances = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
        scopeKey: p.scopeKey,
        metric: p.metric,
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
      const scale = p.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
      const limitFemto = effectiveLimitFemto(p, nowMs);
      const committedFemto = settledNano * scale + carryFemto + heldFemto + debtFemto;
      const availableFemto = limitFemto > committedFemto ? limitFemto - committedFemto : 0n;
      const health = computeHealth(limitFemto, committedFemto, availableFemto);
      if (health === 'exhausted' || (health === 'approaching' && worstHealth === 'healthy')) {
        worstHealth = health;
      }
      caps.push({
        policyId: p.policyId,
        resource: p.resource,
        metric: p.metric,
        window: p.window,
        mode: p.mode,
        effectiveLimit: formatScaledFloor(limitFemto, p.metric),
        settled: formatScaledFloor(settledNano * scale + carryFemto, p.metric),
        held: formatScaledCeil(heldFemto, p.metric),
        available: formatScaledFloor(availableFemto, p.metric),
        percentUsed: limitFemto > 0n ? Math.min(100, Number((committedFemto * 100n) / limitFemto)) : 100,
        resetsAt: getNextUtcResetIso(p.window, nowMs),
      });
    }
    result.set(app.appId, { caps, parentHealth: worstHealth });
  }
  return result;
}

export interface UserQuotaSummary {
  readonly hasOverride: boolean;
  readonly health: ParentQuotaHealth;
}

/**
 * Compute lightweight `quotaSummary` badges for users on `GET /auth/users`.
 * Only users with at least one active `user`-scope policy are included.
 */
export async function computeUserQuotaSummaries(
  docs: IDocumentDatabase,
  installationId: string,
  tenantId: string,
  userIds: readonly string[],
  nowMs: number = Date.now(),
): Promise<Map<string, UserQuotaSummary>> {
  const result = new Map<string, UserQuotaSummary>();
  if (userIds.length === 0) {
    return result;
  }
  const userIdSet = new Set(userIds);
  const policies = (
    await docs.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
      installationId,
      tenantId,
      scopeType: 'user',
    })
  ).filter((p) => p.archivedAtMs === undefined && userIdSet.has(p.scopeId));

  const byUserId = new Map<string, QuotaPolicyRecord[]>();
  for (const p of policies) {
    const arr = byUserId.get(p.scopeId) ?? [];
    arr.push(p);
    byUserId.set(p.scopeId, arr);
  }

  for (const [userId, userPolicies] of byUserId) {
    let worstHealth: ParentQuotaHealth = 'healthy';
    for (const p of userPolicies) {
      const windowBucketKey = buildUtcWindowBucketKey(p.window, nowMs);
      const balances = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
        scopeKey: p.scopeKey,
        metric: p.metric,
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
      const scale = p.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
      const limitFemto = effectiveLimitFemto(p, nowMs);
      const committedFemto = settledNano * scale + carryFemto + heldFemto + debtFemto;
      const availableFemto = limitFemto > committedFemto ? limitFemto - committedFemto : 0n;
      const health = computeHealth(limitFemto, committedFemto, availableFemto);
      if (health === 'exhausted' || (health === 'approaching' && worstHealth === 'healthy')) {
        worstHealth = health;
      }
    }
    result.set(userId, { hasOverride: true, health: worstHealth });
  }
  return result;
}

async function resolveQuotaEntityLabels(
  docs: IDocumentDatabase,
  tenantId: string,
  policies: readonly QuotaPolicyRecord[],
  boostRequests?: readonly QuotaBoostRequestDoc[],
): Promise<Record<string, string>> {
  const userIds = new Set<string>();
  const appIds = new Set<string>();
  for (const p of policies) {
    if (p.scopeType === 'user') {
      userIds.add(p.scopeId);
    } else if (p.scopeType === 'app') {
      appIds.add(p.scopeId);
    }
  }
  if (boostRequests) {
    for (const req of boostRequests) {
      if (req.requestedBy) {
        userIds.add(req.requestedBy);
      }
      if (req.scopeType === 'user') {
        userIds.add(req.scopeId);
      } else if (req.scopeType === 'app') {
        appIds.add(req.scopeId);
      }
    }
  }

  const labels: Record<string, string> = {};
  if (userIds.size > 0) {
    try {
      interface UserLabelDoc extends BaseDocument {
        tenantId: string;
        userId?: string;
        email?: string;
        displayName?: string;
        username?: string;
      }
      const userDocs = await docs.find<UserLabelDoc>('users', { tenantId });
      for (const u of userDocs) {
        if (!u.userId || !userIds.has(u.userId)) {
          continue;
        }
        const label = u.email || u.displayName || u.username;
        if (label) {
          labels[u.userId] = label;
        }
      }
    } catch {
      // Collection may not exist in isolated unit tests.
    }
  }
  if (appIds.size > 0) {
    try {
      interface AppLabelDoc extends BaseDocument {
        tenantId: string;
        appId?: string;
        name?: string;
      }
      const appDocs = await docs.find<AppLabelDoc>('platform_apps', { tenantId });
      for (const a of appDocs) {
        if (!a.appId || !appIds.has(a.appId)) {
          continue;
        }
        if (a.name) {
          labels[a.appId] = a.name;
        }
      }
    } catch {
      // Collection may not exist in isolated unit tests.
    }
  }
  return labels;
}

// ═══════════════════════════════════════════════════════════════════════════
// INTERNAL ROUTE HELPERS
// ═══════════════════════════════════════════════════════════════════════════

function getCookies(request: FastifyRequest): Record<string, string | undefined> {
  return (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies ?? {};
}

function toOperatorPrincipal(request: FastifyRequest): InstallationOperatorCandidate {
  const auth = request.authContext!;
  const base = authContextToPrincipal(auth);
  const extra = auth as AuthContext & { isInstallationOperator?: boolean };
  if (extra.isInstallationOperator === true) {
    return { ...base, isInstallationOperator: true };
  }
  return base;
}

function hasUnifiedPdp(
  pdp: IPolicyDecisionPoint | UnifiedPolicyDecisionPoint,
): pdp is UnifiedPolicyDecisionPoint {
  return typeof (pdp as UnifiedPolicyDecisionPoint).enumerateScopedPermissions === 'function';
}

function principalToPdpSubject(auth: AuthContext): {
  userId: string;
  tenantId: string;
  type: 'user' | 'machine';
} {
  return {
    userId: auth.userId,
    tenantId: auth.namespaceId,
    type: auth.type === 'machine' ? 'machine' : 'user',
  };
}

function isValidCleanupPrefix(prefix: string): boolean {
  if (typeof prefix !== 'string' || prefix.length === 0 || prefix.length > 512) {
    return false;
  }
  if (prefix.includes('\0') || prefix.includes('..') || prefix.startsWith('/')) {
    return false;
  }
  return true;
}

function receiptAmountFemto(receipt: QuotaUsageReceiptRecord): bigint {
  if (receipt.metric === 'ai.cost_nano_usd') {
    return parseBigIntString(receipt.totalChargedFemto, 'totalChargedFemto');
  }
  return parseBigIntString(receipt.totalChargedFemto, 'totalChargedFemto');
}

function buildBalanceView(
  policy: QuotaPolicyRecord,
  balance: QuotaBalanceRecord | null,
  unpricedCalls: number,
  nowMs: number,
) {
  const settledNano = balance ? parseBigIntString(balance.settledNano, 'settledNano') : 0n;
  const carryFemto = balance
    ? parseBigIntString(balance.fractionalCarryFemto, 'fractionalCarryFemto')
    : 0n;
  const heldFemto = balance ? parseBigIntString(balance.heldFemto, 'heldFemto') : 0n;
  const debtFemto = balance
    ? parseBigIntString(balance.providerMismatchDebtFemto, 'providerMismatchDebtFemto')
    : 0n;
  const scale = policy.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
  const limitFemto = effectiveLimitFemto(policy, nowMs);
  const committedFemto = settledNano * scale + carryFemto + heldFemto + debtFemto;
  const availableFemto = limitFemto > committedFemto ? limitFemto - committedFemto : 0n;
  const effectiveLimitNano =
    policy.metric === 'ai.cost_nano_usd' ? floorFemtoToNano(limitFemto) : limitFemto;
  const policyOverageNano =
    settledNano > effectiveLimitNano ? settledNano - effectiveLimitNano : 0n;
  const percentUsed =
    limitFemto > 0n ? Math.min(100, Number((committedFemto * 100n) / limitFemto)) : 100;

  return {
    policyId: policy.policyId,
    scopeType: policy.scopeType,
    scopeId: policy.scopeId,
    scopeKey: policy.scopeKey,
    resource: policy.resource,
    metric: policy.metric,
    window: policy.window,
    windowBucketKey: balance?.windowBucketKey ?? buildUtcWindowBucketKey(policy.window, nowMs),
    resetGeneration: balance?.resetGeneration ?? 0,
    mode: policy.mode,
    effectiveLimitNano: effectiveLimitNano.toString(),
    settledNano: settledNano.toString(),
    heldNano: formatScaledCeil(heldFemto, policy.metric),
    availableNano: formatScaledFloor(availableFemto, policy.metric),
    providerMismatchDebtNano: formatScaledCeil(debtFemto, policy.metric),
    policyOverageNano: policyOverageNano.toString(),
    unpricedCalls,
    percentUsed,
    health: computeHealth(limitFemto, committedFemto, availableFemto),
    resetsAt: getNextUtcResetIso(policy.window, nowMs),
  };
}

function sendForbidden(reply: FastifyReply, permission?: string, message?: string) {
  return sendAuthError(reply, 403, permission, message);
}

// ═══════════════════════════════════════════════════════════════════════════
// ROUTE REGISTRATION
// ═══════════════════════════════════════════════════════════════════════════

export function registerQuotaRoutes(
  app: FastifyInstance,
  deps: QuotaRoutesDeps,
): void {
  const now = deps.now ?? Date.now;
  const multiTenant = deps.multiTenant ?? false;
  const installationId = deps.installationId ?? process.env.KB_INSTALLATION_ID ?? 'default';
  const installationOperatorIds = deps.installationOperatorIds ?? [];
  const bootstrapTenantId = deps.bootstrapTenantId;
  const volatileKvWarning = deps.volatileKv ?? !deps.kv;
  const docs = deps.docs;
  const pdp = deps.pdp;
  const engine =
    deps.quotaEngine ??
    (docs
      ? new QuotaGovernanceEngine({
          docs,
          kv: deps.kv,
          logger: deps.logger,
          now,
          volatileKv: volatileKvWarning,
        })
      : undefined);

  const ensureQuotaReady = async (reply: FastifyReply): Promise<boolean> => {
    if (!docs || !engine) {
      void reply.code(503).send({
        ok: false,
        error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
          message: 'Quota governance document store is not configured.',
        }),
      });
      return false;
    }
    await engine.ensureCollections();
    return true;
  };

  const checkCsrfWithAudit = async (
    request: FastifyRequest,
    reply: FastifyReply,
    action: string,
    projectId?: string,
  ): Promise<boolean> => {
    if (!deps.authEnabled || !getCookies(request)[COOKIE_ACCESS]) {
      return true;
    }
    const cookieVal = getCookies(request)[COOKIE_CSRF];
    const headerVal = request.headers['x-csrf-token'];
    const headerStr = typeof headerVal === 'string' ? headerVal : undefined;
    if (!verifyCsrfToken(cookieVal, headerStr)) {
      const auth = request.authContext;
      if (auth) {
        await writeQuotaAuditEvent(docs, {
          event: action,
          outcome: 'denied',
          tenantId: auth.namespaceId,
          actorId: auth.userId,
          actorType: auth.type,
          ...(projectId ? { projectId } : {}),
          details: { reason: 'csrf_mismatch' },
          nowMs: now(),
        });
      }
      sendForbidden(reply, undefined, 'CSRF token mismatch');
      return false;
    }
    return true;
  };

  const auditDenied = async (
    auth: AuthContext,
    event: string,
    reason: string,
    extra?: { projectId?: string; targetId?: string; permission?: string },
  ) => {
    await writeQuotaAuditEvent(docs, {
      event,
      outcome: 'denied',
      tenantId: auth.namespaceId,
      actorId: auth.userId,
      actorType: auth.type,
      ...(extra?.projectId ? { projectId: extra.projectId } : {}),
      ...(extra?.targetId ? { targetId: extra.targetId } : {}),
      details: {
        reason,
        ...(extra?.permission ? { permission: extra.permission } : {}),
      },
      nowMs: now(),
    });
  };

  const enforceInstallationOperator = async (
    request: FastifyRequest,
    reply: FastifyReply,
    event: string,
    targetId?: string,
  ): Promise<boolean> => {
    const auth = request.authContext!;
    const principal = toOperatorPrincipal(request);
    try {
      requireInstallationOperator(principal, {
        multiTenant,
        installationOperatorIds,
        ...(bootstrapTenantId !== undefined ? { bootstrapTenantId } : {}),
      });
      return true;
    } catch (err) {
      await auditDenied(
        auth,
        event,
        err instanceof GatewayAuthError ? err.message : 'installation_operator_required',
        { targetId },
      );
      sendForbidden(
        reply,
        'installation-operator',
        err instanceof Error ? err.message : 'Installation operator authority required.',
      );
      return false;
    }
  };

  const checkPdp = async (
    auth: AuthContext,
    permission: string,
    projectId?: string,
  ): Promise<boolean> => {
    if (!deps.authEnabled || !pdp) {
      return !deps.authEnabled;
    }
    if (hasUnifiedPdp(pdp)) {
      const principal = authContextToPrincipal(auth);
      const decision = await pdp.authorize({
        principal,
        action: permission,
        ...(projectId !== undefined
          ? { resource: { type: 'project', id: projectId, tenantId: auth.namespaceId, projectId } }
          : {}),
      });
      return decision.allow;
    }
    const resource =
      projectId !== undefined
        ? { type: 'project', id: projectId, tenantId: auth.namespaceId }
        : undefined;
    const ctx =
      projectId !== undefined
        ? { projectId, principal: authContextToPrincipal(auth) }
        : { principal: authContextToPrincipal(auth) };
    const decision = await pdp.check(principalToPdpSubject(auth), permission, resource, ctx);
    return decision.allow;
  };

  const getEffectiveProjectPermissions = async (
    auth: AuthContext,
    principal: AuthenticatedPrincipal,
    projectId: string,
  ): Promise<string[]> => {
    if (!deps.authEnabled || !pdp) {
      return deps.authEnabled ? [] : ['*'];
    }
    if (hasUnifiedPdp(pdp)) {
      const res = await pdp.enumerateScopedPermissions(principal, { projectId });
      return res.permissions;
    }
    const candidates = [
      PERMISSIONS.PROJECTS_READ,
      PERMISSIONS.PROJECTS_WRITE,
      PERMISSIONS.QUOTAS_READ,
      PERMISSIONS.QUOTAS_WRITE,
    ];
    const allowed: string[] = [];
    const resource = { type: 'project', id: projectId, tenantId: auth.namespaceId };
    const ctx = { projectId, principal };
    for (const perm of candidates) {
      const res = await pdp.check(principalToPdpSubject(auth), perm, resource, ctx);
      if (res.allow) {
        allowed.push(perm);
      }
    }
    return allowed;
  };

  const requireMutationAuth = async (
    request: FastifyRequest,
    reply: FastifyReply,
    event: string,
    permission: string,
    opts?: { projectId?: string; skipPdp?: boolean },
  ): Promise<AuthContext | null> => {
    const auth = request.authContext;
    if (!auth) {
      sendAuthError(reply, 401);
      return null;
    }
    const principal = toOperatorPrincipal(request);
    if (!hasHumanAssurance(principal)) {
      await auditDenied(auth, event, `human_assurance_required:${principal.kind}`, {
        projectId: opts?.projectId,
        permission,
      });
      sendForbidden(
        reply,
        permission,
        `Operation requires human operator assurance (caller kind="${principal.kind}").`,
      );
      return null;
    }
    if (!(await checkCsrfWithAudit(request, reply, event, opts?.projectId))) {
      return null;
    }
    if (!opts?.skipPdp) {
      const allowed = await checkPdp(auth, permission, opts?.projectId);
      if (!allowed) {
        await auditDenied(auth, event, 'permission_denied', {
          projectId: opts?.projectId,
          permission,
        });
        sendForbidden(reply, permission);
        return null;
      }
    }
    return auth;
  };

  const getTenantRevision = async (
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<number> => {
    const finder = tx ?? docs!;
    const rows = await finder.find<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      { revisionKey: `ten:${tenantId}` },
    );
    return rows[0]?.policyRevision ?? 0;
  };

  const bumpTenantRevision = async (
    tx: IDocumentTransaction,
    tenantId: string,
    nowMs: number,
  ): Promise<number> => {
    const revisionKey = `ten:${tenantId}`;
    const rows = await tx.find<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      { revisionKey },
    );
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
  };

  const bumpRevisionForScope = async (
    tx: IDocumentTransaction,
    scopeType: QuotaScopeType,
    tenantId: string,
    nowMs: number,
  ): Promise<number> => {
    const revisionKey =
      scopeType === 'installation' ? `inst:${installationId}` : `ten:${tenantId}`;
    const rows = await tx.find<QuotaPolicyRevisionRecord>(
      QUOTA_COLLECTIONS.policyRevisions,
      { revisionKey },
    );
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
  };

  const saveTenantSnapshotInTx = async (
    tx: IDocumentTransaction,
    tenantId: string,
    currentRevision: number,
    nowMs: number,
  ): Promise<void> => {
    const currentPolicies = (
      await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
        installationId,
        tenantId,
      })
    ).filter((p) => p.archivedAtMs === undefined);
    const snapshotKey = `snapshot:ten:${tenantId}:${currentRevision}`;
    const existingSnap = (
      await tx.find<QuotaPolicySnapshotDoc>(QUOTA_COLLECTIONS.policyRevisions, {
        revisionKey: snapshotKey,
      })
    )[0];
    if (existingSnap) {
      await tx.updateById<QuotaPolicySnapshotDoc>(
        QUOTA_COLLECTIONS.policyRevisions,
        existingSnap.id,
        {
          $set: {
            snapshotPolicies: currentPolicies.map((p) => ({ ...p })),
            updatedAtMs: nowMs,
          },
        },
      );
    } else {
      await tx.insertOne<QuotaPolicySnapshotDoc>(QUOTA_COLLECTIONS.policyRevisions, {
        revisionKey: snapshotKey,
        policyRevision: currentRevision,
        updatedAtMs: nowMs,
        snapshotPolicies: currentPolicies.map((p) => ({ ...p })),
      });
    }

    const latestKey = `snapshot_latest:ten:${tenantId}`;
    const latestDoc = (
      await tx.find<QuotaPolicySnapshotDoc>(QUOTA_COLLECTIONS.policyRevisions, {
        revisionKey: latestKey,
      })
    )[0];
    if (latestDoc) {
      await tx.updateById<QuotaPolicySnapshotDoc>(
        QUOTA_COLLECTIONS.policyRevisions,
        latestDoc.id,
        {
          $set: {
            policyRevision: currentRevision,
            latestSnapshotRevision: currentRevision,
            snapshotPolicies: currentPolicies.map((p) => ({ ...p })),
            updatedAtMs: nowMs,
          },
        },
      );
    } else {
      await tx.insertOne<QuotaPolicySnapshotDoc>(QUOTA_COLLECTIONS.policyRevisions, {
        revisionKey: latestKey,
        policyRevision: currentRevision,
        latestSnapshotRevision: currentRevision,
        snapshotPolicies: currentPolicies.map((p) => ({ ...p })),
        updatedAtMs: nowMs,
      });
    }
  };

  const loadBalancesForPolicies = async (
    policies: readonly QuotaPolicyRecord[],
    receipts: readonly QuotaUsageReceiptRecord[],
    nowMs: number,
  ) => {
    const unpricedByScope = new Map<string, number>();
    for (const r of receipts) {
      if (r.pricingSource === 'unknown' || r.pricingSource === 'fallback_max') {
        for (const snap of r.allocationSnapshots) {
          const key = `${snap.scopeKey}|${r.metric}`;
          unpricedByScope.set(key, (unpricedByScope.get(key) ?? 0) + 1);
        }
      }
    }

    const views = [];
    for (const p of policies) {
      const bucket = buildUtcWindowBucketKey(p.window, nowMs);
      const balances = await docs!.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
        scopeKey: p.scopeKey,
        metric: p.metric,
        windowBucketKey: bucket,
      });
      let latest = balances.reduce<QuotaBalanceRecord | null>(
        (best, b) => (!best || b.resetGeneration > best.resetGeneration ? b : best),
        null,
      );
      if (
        !latest &&
        (p.scopeType === 'user_default' || p.scopeType === 'project_default')
      ) {
        const concreteType = p.scopeType === 'user_default' ? 'user' : 'project';
        const overriddenScopeKeys = new Set(
          policies
            .filter(
              (o) =>
                o.scopeType === concreteType &&
                o.metric === p.metric &&
                (p.scopeType !== 'user_default' || o.projectId === '_org'),
            )
            .map((o) => o.scopeKey),
        );
        const candidates = await docs!.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
          installationId: p.installationId,
          tenantId: p.tenantId,
          ...(p.scopeType === 'user_default' ? { projectId: '_org' } : {}),
          scopeType: concreteType,
          metric: p.metric,
          windowBucketKey: bucket,
        });
        const latestByScope = new Map<string, QuotaBalanceRecord>();
        for (const row of candidates) {
          if (overriddenScopeKeys.has(row.scopeKey)) {
            continue;
          }
          const prev = latestByScope.get(row.scopeKey);
          if (!prev || row.resetGeneration > prev.resetGeneration) {
            latestByScope.set(row.scopeKey, row);
          }
        }
        const scale = p.metric === 'ai.cost_nano_usd' ? FEMTO_PER_NANO : 1n;
        let peakCommitted = -1n;
        for (const candidate of latestByScope.values()) {
          const committed =
            parseBigIntString(candidate.settledNano, 'settledNano') * scale +
            parseBigIntString(candidate.fractionalCarryFemto, 'fractionalCarryFemto') +
            parseBigIntString(candidate.heldFemto, 'heldFemto') +
            parseBigIntString(candidate.providerMismatchDebtFemto, 'providerMismatchDebtFemto');
          if (committed > peakCommitted) {
            peakCommitted = committed;
            latest = candidate;
          }
        }
      }
      const unpricedCalls = unpricedByScope.get(`${p.scopeKey}|${p.metric}`) ?? 0;
      views.push(buildBalanceView(p, latest, unpricedCalls, nowMs));
    }
    return views;
  };

  const computeEffectiveBottleneck = (
    balances: ReturnType<typeof buildBalanceView>[],
  ) => {
    if (balances.length === 0) {
      return null;
    }
    let bottleneck = balances[0]!;
    for (const b of balances.slice(1)) {
      if (b.health === 'exhausted' && bottleneck.health !== 'exhausted') {
        bottleneck = b;
        continue;
      }
      if (b.percentUsed > bottleneck.percentUsed) {
        bottleneck = b;
      } else if (
        b.percentUsed === bottleneck.percentUsed &&
        parseBigIntString(b.availableNano, 'availableNano') <
          parseBigIntString(bottleneck.availableNano, 'availableNano')
      ) {
        bottleneck = b;
      }
    }
    return {
      policyId: bottleneck.policyId,
      scopeType: bottleneck.scopeType,
      scopeId: bottleneck.scopeId,
      scopeKey: bottleneck.scopeKey,
      metric: bottleneck.metric,
      mode: bottleneck.mode,
      availableNano: bottleneck.availableNano,
      percentUsed: bottleneck.percentUsed,
      health: bottleneck.health,
      resetsAt: bottleneck.resetsAt,
      explanation: `${bottleneck.scopeType}:${bottleneck.scopeId} on ${bottleneck.metric} is at ${bottleneck.percentUsed}% utilization (${bottleneck.availableNano} remaining, resets ${bottleneck.resetsAt}).`,
    };
  };

  const summarizeObserved = (
    receipts: readonly QuotaUsageReceiptRecord[],
    nowMs: number,
  ) => {
    const summarizeWindow = (sinceMs: number) => {
      let costFemto = 0n;
      let receiptCount = 0;
      let unpricedCalls = 0;
      let mismatchCount = 0;
      for (const r of receipts) {
        if (r.createdAt < sinceMs) {
          continue;
        }
        receiptCount += 1;
        if (r.metric === 'ai.cost_nano_usd') {
          costFemto += parseBigIntString(r.totalChargedFemto, 'totalChargedFemto');
        }
        if (r.pricingSource === 'unknown' || r.pricingSource === 'fallback_max') {
          unpricedCalls += 1;
        }
        if (r.pricingMismatch) {
          mismatchCount += 1;
        }
      }
      return {
        receiptCount,
        aiCostNanoUsd: floorFemtoToNano(costFemto).toString(),
        unpricedCalls,
        mismatchCount,
      };
    };
    return {
      last24h: summarizeWindow(nowMs - DAY_MS),
      last30d: summarizeWindow(nowMs - MONTH_MS),
    };
  };

  const upsertPolicyInTx = async (
    tx: IDocumentTransaction,
    tenantId: string,
    parsed: ParsedQuotaPolicyInput,
    nowMs: number,
    explicitPolicyId?: string,
  ): Promise<QuotaPolicyRecord> => {
    const norm = normalizeScopeCoordinate({
      installationId,
      tenantId,
      projectId: parsed.projectId,
      scopeType: parsed.scopeType,
      scopeId: parsed.scopeId,
    });
    const scopeKey = buildScopeKey(norm);
    const rev = await bumpRevisionForScope(tx, norm.scopeType, tenantId, nowMs);
    const existingRows = await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
      scopeKey,
      metric: parsed.metric,
    });
    const existing = existingRows.find((r) => r.archivedAtMs === undefined);
    if (existing) {
      const shouldClearBoost =
        existing.boost !== undefined &&
        (existing.window !== parsed.window || existing.limitCanonical !== parsed.limitCanonical);
      return (await tx.updateById<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, existing.id, {
        $set: {
          resource: parsed.resource,
          window: parsed.window,
          mode: parsed.mode,
          limitCanonical: parsed.limitCanonical,
          thresholdsPct: [...parsed.thresholdsPct],
          unpricedModelPolicy: parsed.unpricedModelPolicy,
          ...(parsed.maxFallbackRatePer1MUsd !== undefined
            ? { maxFallbackRatePer1MUsd: parsed.maxFallbackRatePer1MUsd }
            : {}),
          revision: rev,
        },
        ...(shouldClearBoost ? { $unset: { boost: 1 } } : {}),
      }))!;
    }
    return tx.insertOne<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
      policyId: explicitPolicyId ?? randomUUID(),
      installationId: norm.installationId,
      tenantId: norm.tenantId,
      projectId: norm.projectId,
      scopeType: norm.scopeType,
      scopeId: norm.scopeId,
      scopeKey,
      resource: parsed.resource,
      metric: parsed.metric,
      window: parsed.window,
      mode: parsed.mode,
      limitCanonical: parsed.limitCanonical,
      thresholdsPct: [...parsed.thresholdsPct],
      unpricedModelPolicy: parsed.unpricedModelPolicy,
      ...(parsed.maxFallbackRatePer1MUsd !== undefined
        ? { maxFallbackRatePer1MUsd: parsed.maxFallbackRatePer1MUsd }
        : {}),
      revision: rev,
    });
  };

  // ═════════════════════════════════════════════════════════════════════════
  // ADMIN ROUTES: /api/v1/admin/quotas/*
  // ═════════════════════════════════════════════════════════════════════════

  app.get('/api/v1/admin/quotas', { config: { authScope: 'organization', ux: 'raw' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401);
    }
    const principal = toOperatorPrincipal(request);
    const canSeeInstallation = isInstallationOperator(principal, {
      multiTenant,
      installationOperatorIds,
    });
    const allowedTenant = await checkPdp(auth, PERMISSIONS.QUOTAS_READ);
    if (!allowedTenant && !canSeeInstallation) {
      await auditDenied(auth, 'quota.admin.read', 'permission_denied', {
        permission: PERMISSIONS.QUOTAS_READ,
      });
      return sendForbidden(reply, PERMISSIONS.QUOTAS_READ);
    }
    if (!(await ensureQuotaReady(reply))) {
      return;
    }

    const nowMs = now();
    const tenantPolicies = allowedTenant
      ? (
          await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
            installationId,
            tenantId: auth.namespaceId,
          })
        ).filter((p) => p.archivedAtMs === undefined)
      : [];
    const instPolicies = canSeeInstallation
      ? (
          await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
            installationId,
            scopeType: 'installation',
          })
        ).filter((p) => p.archivedAtMs === undefined)
      : [];
    const policies = [...instPolicies, ...tenantPolicies];

    const receipts = await docs!.find<QuotaUsageReceiptRecord>(
      QUOTA_COLLECTIONS.usageReceipts,
      { installationId, tenantId: auth.namespaceId },
      { sort: { createdAt: -1 }, limit: MAX_RECEIPTS_LIMIT },
    );
    const recentReceipts = receipts.slice(0, DEFAULT_RECEIPTS_LIMIT);
    const incidents = await docs!.find<QuotaIncidentRecord>(
      QUOTA_COLLECTIONS.incidents,
      { installationId, tenantId: auth.namespaceId },
      { sort: { occurredAtMs: -1 }, limit: 100 },
    );
    const balances = await loadBalancesForPolicies(policies, receipts, nowMs);
    const policyRevision = await getTenantRevision(auth.namespaceId);

    return reply.send({
      ok: true,
      data: {
        policies,
        balances,
        recentReceipts,
        incidents,
        policyRevision,
        volatileKvWarning,
        presets: Object.values(QUOTA_PRESETS),
        observedSummary: summarizeObserved(receipts, nowMs),
        effectiveBottleneck: computeEffectiveBottleneck(balances),
        canManageInstallation: canSeeInstallation,
        multiTenant: Boolean(multiTenant),
        entityLabels: await resolveQuotaEntityLabels(docs!, auth.namespaceId, policies),
      },
    });
  });

  app.get<{
    Querystring: { metric?: string; limit?: string; window?: string };
  }>('/api/v1/admin/quotas/backtest', { config: { authScope: 'organization', ux: 'raw' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401);
    }
    if (!(await checkPdp(auth, PERMISSIONS.QUOTAS_READ))) {
      await auditDenied(auth, 'quota.admin.backtest', 'permission_denied', {
        permission: PERMISSIONS.QUOTAS_READ,
      });
      return sendForbidden(reply, PERMISSIONS.QUOTAS_READ);
    }
    if (!(await ensureQuotaReady(reply))) {
      return;
    }

    const rawMetric = request.query?.metric;
    const rawLimit = request.query?.limit;
    const rawWindow = request.query?.window ?? 'day';

    if (typeof rawMetric !== 'string' || !VALID_METRICS.has(rawMetric as QuotaMetric)) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: `Invalid metric: "${String(rawMetric)}".`,
        }),
      });
    }
    const metric = rawMetric as QuotaMetric;

    if (typeof rawWindow !== 'string' || !VALID_BACKTEST_WINDOWS.has(rawWindow as QuotaWindow)) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: `Invalid backtest window: "${String(rawWindow)}".`,
        }),
      });
    }
    const window = rawWindow as QuotaWindow;

    const isDecimalUsd =
      metric === 'ai.cost_nano_usd' && typeof rawLimit === 'string' && rawLimit.includes('.');
    const parsedLimit = parseQuotaLimitCanonical(
      metric,
      isDecimalUsd ? undefined : rawLimit,
      isDecimalUsd ? rawLimit : undefined,
    );
    if (!parsedLimit.ok) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: parsedLimit.message,
        }),
      });
    }

    const limitCanonical = parseBigIntString(parsedLimit.value, 'limit');
    const limitComparable =
      metric === 'ai.cost_nano_usd' ? limitCanonical * FEMTO_PER_NANO : limitCanonical;

    const receipts = await docs!.find<QuotaUsageReceiptRecord>(
      QUOTA_COLLECTIONS.usageReceipts,
      { installationId, tenantId: auth.namespaceId, metric },
      { sort: { createdAt: 1 } },
    );

    if (receipts.length === 0) {
      return reply.send({
        ok: true,
        data: {
          metric,
          window,
          limitCanonical: parsedLimit.value,
          hasHistory: false,
          observationCount: 0,
          firstObservationDate: null,
          lastObservationDate: null,
          windowBuckets: 0,
          peak: null,
          average: null,
          daysExceedingLimit: 0,
          windowsExceedingLimit: 0,
          pricedCount: 0,
          unpricedCount: 0,
          pricedCoveragePct: null,
          note: 'No retained usage receipts found for this metric (empty history, distinct from $0 observed spend).',
        },
      });
    }

    const byWindow = new Map<string, bigint>();
    const byDay = new Map<string, bigint>();
    let pricedCount = 0;
    let unpricedCount = 0;
    let firstTs = receipts[0]!.createdAt;
    let lastTs = receipts[0]!.createdAt;

    for (const r of receipts) {
      if (r.createdAt < firstTs) {
        firstTs = r.createdAt;
      }
      if (r.createdAt > lastTs) {
        lastTs = r.createdAt;
      }
      const amt = receiptAmountFemto(r);
      const wKey = buildUtcWindowBucketKey(window, r.createdAt);
      byWindow.set(wKey, (byWindow.get(wKey) ?? 0n) + amt);
      const dKey = buildUtcWindowBucketKey('day', r.createdAt);
      byDay.set(dKey, (byDay.get(dKey) ?? 0n) + amt);
      if (r.pricingSource === 'unknown' || r.pricingSource === 'fallback_max') {
        unpricedCount += 1;
      } else {
        pricedCount += 1;
      }
    }

    let peakComparable = 0n;
    let sumComparable = 0n;
    let windowsExceedingLimit = 0;
    for (const total of byWindow.values()) {
      sumComparable += total;
      if (total > peakComparable) {
        peakComparable = total;
      }
      if (total > limitComparable) {
        windowsExceedingLimit += 1;
      }
    }

    let daysExceedingLimit = 0;
    for (const total of byDay.values()) {
      if (total > limitComparable) {
        daysExceedingLimit += 1;
      }
    }

    const bucketCount = BigInt(byWindow.size);
    const avgComparable = bucketCount > 0n ? sumComparable / bucketCount : 0n;
    const formatOut = (val: bigint) =>
      metric === 'ai.cost_nano_usd' ? floorFemtoToNano(val).toString() : val.toString();
    const pricedCoveragePct = Math.round((pricedCount / receipts.length) * 10000) / 100;

    return reply.send({
      ok: true,
      data: {
        metric,
        window,
        limitCanonical: parsedLimit.value,
        hasHistory: true,
        observationCount: receipts.length,
        firstObservationDate: new Date(firstTs).toISOString(),
        lastObservationDate: new Date(lastTs).toISOString(),
        windowBuckets: byWindow.size,
        peak: formatOut(peakComparable),
        average: formatOut(avgComparable),
        daysExceedingLimit,
        windowsExceedingLimit,
        pricedCount,
        unpricedCount,
        pricedCoveragePct,
        note:
          peakComparable === 0n
            ? 'Retained observations exist and sum to 0.'
            : `Computed from ${receipts.length} retained usage receipts.`,
      },
    });
  });

  app.post('/api/v1/admin/quotas', { config: { authScope: 'organization', ux: 'raw' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401);
    }

    const rawBody =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : undefined;
    // Authorize BEFORE full body validation so non-operators / unauthorized callers always fail closed with 403.
    // Installation scope MUST pass requireInstallationOperator BEFORE any tenant wildcard `*` check.
    if (rawBody?.scopeType === 'installation') {
      if (!(await enforceInstallationOperator(request, reply, 'quota.policy.create'))) {
        return;
      }
      if (!(await checkCsrfWithAudit(request, reply, 'quota.policy.create'))) {
        return;
      }
    } else {
      const ok = await requireMutationAuth(
        request,
        reply,
        'quota.policy.create',
        PERMISSIONS.QUOTAS_WRITE,
      );
      if (!ok) {
        return;
      }
    }

    const parsed = parseQuotaPolicyBody(request.body);
    if (!parsed.ok) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { message: parsed.message }),
      });
    }

    if (!(await ensureQuotaReady(reply))) {
      return;
    }

    const nowMs = now();
    const policy = await docs!.transaction(async (tx) => {
      if (parsed.value.scopeType !== 'installation') {
        const preRev = await getTenantRevision(auth.namespaceId, tx);
        await saveTenantSnapshotInTx(tx, auth.namespaceId, preRev, nowMs);
      }
      const norm = normalizeScopeCoordinate({
        installationId,
        tenantId: auth.namespaceId,
        projectId: parsed.value.projectId,
        scopeType: parsed.value.scopeType,
        scopeId: parsed.value.scopeId,
      });
      const existingRows = await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
        scopeKey: buildScopeKey(norm),
        metric: parsed.value.metric,
      });
      const existed = existingRows.some((r) => r.archivedAtMs === undefined);
      const saved = await upsertPolicyInTx(tx, auth.namespaceId, parsed.value, nowMs);
      await writeQuotaAuditEvent(
        docs,
        {
          event: existed ? 'quota.policy.updated' : 'quota.policy.created',
          outcome: 'success',
          tenantId: auth.namespaceId,
          actorId: auth.userId,
          projectId: saved.projectId,
          targetId: saved.policyId,
          details: {
            scopeType: saved.scopeType,
            scopeKey: saved.scopeKey,
            metric: saved.metric,
            mode: saved.mode,
            limitCanonical: saved.limitCanonical,
          },
          nowMs,
        },
        tx,
      );
      return saved;
    });
    engine!.invalidatePolicyCache();

    return reply.code(201).send({ ok: true, data: { policy } });
  });

  app.put<{ Params: { policyId: string } }>(
    '/api/v1/admin/quotas/:policyId',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }
      const existing = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          policyId: request.params.policyId,
        })
      )[0];
      if (!existing || existing.archivedAtMs !== undefined) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Quota policy "${request.params.policyId}" not found.`,
          }),
        });
      }

      const rawBody =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const touchesInstallation =
        existing.scopeType === 'installation' || rawBody.scopeType === 'installation';

      if (touchesInstallation) {
        if (
          !(await enforceInstallationOperator(
            request,
            reply,
            'quota.policy.update',
            existing.policyId,
          ))
        ) {
          return;
        }
        if (!(await checkCsrfWithAudit(request, reply, 'quota.policy.update'))) {
          return;
        }
      } else {
        const ok = await requireMutationAuth(
          request,
          reply,
          'quota.policy.update',
          PERMISSIONS.QUOTAS_WRITE,
        );
        if (!ok) {
          return;
        }
        if (existing.tenantId !== auth.namespaceId) {
          await auditDenied(auth, 'quota.policy.update', 'cross_tenant_denied', {
            targetId: existing.policyId,
          });
          return sendForbidden(reply, PERMISSIONS.QUOTAS_WRITE, 'Cross-tenant policy mutation denied.');
        }
      }

      const merged = {
        scopeType: rawBody.scopeType ?? existing.scopeType,
        scopeId: rawBody.scopeId ?? existing.scopeId,
        projectId: rawBody.projectId ?? existing.projectId,
        resource: rawBody.resource ?? existing.resource,
        metric: rawBody.metric ?? existing.metric,
        window: rawBody.window ?? existing.window,
        mode: rawBody.mode ?? existing.mode,
        ...(rawBody.limitUsd !== undefined
          ? { limitUsd: rawBody.limitUsd }
          : { limitCanonical: rawBody.limitCanonical ?? existing.limitCanonical }),
        thresholdsPct: rawBody.thresholdsPct ?? existing.thresholdsPct,
        unpricedModelPolicy: rawBody.unpricedModelPolicy ?? existing.unpricedModelPolicy,
        ...(rawBody.maxFallbackRatePer1MUsd !== undefined
          ? { maxFallbackRatePer1MUsd: rawBody.maxFallbackRatePer1MUsd }
          : existing.maxFallbackRatePer1MUsd !== undefined
            ? { maxFallbackRatePer1MUsd: existing.maxFallbackRatePer1MUsd }
            : {}),
      };
      const parsed = parseQuotaPolicyBody(merged, existing.projectId);
      if (!parsed.ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { message: parsed.message }),
        });
      }

      const nextScopeCoord = normalizeScopeCoordinate({
        installationId,
        tenantId: parsed.value.scopeType === 'installation' ? '_all' : existing.tenantId,
        projectId: parsed.value.projectId,
        scopeType: parsed.value.scopeType,
        scopeId: parsed.value.scopeId,
      });
      const nextScopeKey = buildScopeKey(nextScopeCoord);
      const nowMs = now();
      const dupOrUpdated = await docs!.transaction(async (tx) => {
        const current = (
          await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
            policyId: existing.policyId,
          })
        ).find((row) => row.archivedAtMs === undefined);
        if (!current) {
          return { notFound: true as const };
        }
        if (nextScopeKey !== current.scopeKey || parsed.value.metric !== current.metric) {
          const duplicates = (
            await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
              scopeKey: nextScopeKey,
              metric: parsed.value.metric,
            })
          ).filter(
            (row) => row.archivedAtMs === undefined && row.policyId !== current.policyId,
          );
          if (duplicates.length > 0) {
            return { conflict: true as const };
          }
        }
        if (!touchesInstallation) {
          const preRev = await getTenantRevision(auth.namespaceId, tx);
          await saveTenantSnapshotInTx(tx, auth.namespaceId, preRev, nowMs);
        }
        const rev = await bumpRevisionForScope(tx, parsed.value.scopeType, current.tenantId, nowMs);
        const shouldClearBoost =
          current.boost !== undefined &&
          (current.window !== parsed.value.window ||
            current.metric !== parsed.value.metric ||
            current.scopeKey !== nextScopeKey ||
            current.limitCanonical !== parsed.value.limitCanonical);
        const saved = (await tx.updateById<QuotaPolicyRecord>(
          QUOTA_COLLECTIONS.policies,
          current.id,
          {
            $set: {
              scopeType: nextScopeCoord.scopeType,
              scopeId: nextScopeCoord.scopeId,
              projectId: nextScopeCoord.projectId,
              scopeKey: nextScopeKey,
              resource: parsed.value.resource,
              metric: parsed.value.metric,
              window: parsed.value.window,
              mode: parsed.value.mode,
              limitCanonical: parsed.value.limitCanonical,
              thresholdsPct: [...parsed.value.thresholdsPct],
              unpricedModelPolicy: parsed.value.unpricedModelPolicy,
              ...(parsed.value.maxFallbackRatePer1MUsd !== undefined
                ? { maxFallbackRatePer1MUsd: parsed.value.maxFallbackRatePer1MUsd }
                : {}),
              revision: rev,
            },
            ...(shouldClearBoost ? { $unset: { boost: 1 } } : {}),
          },
        ))!;
        await writeQuotaAuditEvent(
          docs,
          {
            event: 'quota.policy.updated',
            outcome: 'success',
            tenantId: auth.namespaceId,
            actorId: auth.userId,
            projectId: saved.projectId,
            targetId: saved.policyId,
            details: { mode: saved.mode, limitCanonical: saved.limitCanonical, revision: String(rev) },
            nowMs,
          },
          tx,
        );
        return { conflict: false as const, saved };
      });
      if ('notFound' in dupOrUpdated) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Quota policy "${request.params.policyId}" not found.`,
          }),
        });
      }
      if (dupOrUpdated.conflict) {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: `Duplicate active quota policy already exists for scopeKey "${nextScopeKey}" and metric "${parsed.value.metric}".`,
          }),
        });
      }
      const updated = dupOrUpdated.saved;
      engine!.invalidatePolicyCache();

      return reply.send({ ok: true, data: { policy: updated } });
    },
  );

  app.delete<{ Params: { policyId: string } }>(
    '/api/v1/admin/quotas/:policyId',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }
      const existing = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          policyId: request.params.policyId,
        })
      )[0];
      if (!existing || existing.archivedAtMs !== undefined) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Quota policy "${request.params.policyId}" not found.`,
          }),
        });
      }

      if (existing.scopeType === 'installation') {
        if (
          !(await enforceInstallationOperator(
            request,
            reply,
            'quota.policy.delete',
            existing.policyId,
          ))
        ) {
          return;
        }
        if (!(await checkCsrfWithAudit(request, reply, 'quota.policy.delete'))) {
          return;
        }
      } else {
        const ok = await requireMutationAuth(
          request,
          reply,
          'quota.policy.delete',
          PERMISSIONS.QUOTAS_WRITE,
        );
        if (!ok) {
          return;
        }
        if (existing.tenantId !== auth.namespaceId) {
          await auditDenied(auth, 'quota.policy.delete', 'cross_tenant_denied', {
            targetId: existing.policyId,
          });
          return sendForbidden(reply, PERMISSIONS.QUOTAS_WRITE, 'Cross-tenant policy delete denied.');
        }
      }

      const nowMs = now();
      await docs!.transaction(async (tx) => {
        if (existing.scopeType !== 'installation') {
          const preRev = await getTenantRevision(auth.namespaceId, tx);
          await saveTenantSnapshotInTx(tx, auth.namespaceId, preRev, nowMs);
        }
        const rev = await bumpRevisionForScope(tx, existing.scopeType, existing.tenantId, nowMs);
        await tx.updateById<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, existing.id, {
          $set: { archivedAtMs: nowMs, revision: rev },
        });
        await writeQuotaAuditEvent(
          docs,
          {
            event: 'quota.policy.deleted',
            outcome: 'success',
            tenantId: auth.namespaceId,
            actorId: auth.userId,
            projectId: existing.projectId,
            targetId: existing.policyId,
            details: { revision: String(rev) },
            nowMs,
          },
          tx,
        );
      });
      engine!.invalidatePolicyCache();

      return reply.send({ ok: true });
    },
  );

  app.post<{ Params: { policyId: string }; Body: { reason?: string } }>(
    '/api/v1/admin/quotas/:policyId/reset-window',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }
      const existing = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          policyId: request.params.policyId,
        })
      )[0];
      if (!existing || existing.archivedAtMs !== undefined) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Quota policy "${request.params.policyId}" not found.`,
          }),
        });
      }

      if (existing.scopeType === 'installation') {
        if (
          !(await enforceInstallationOperator(
            request,
            reply,
            'quota.window.reset',
            existing.policyId,
          ))
        ) {
          return;
        }
        if (!(await checkCsrfWithAudit(request, reply, 'quota.window.reset'))) {
          return;
        }
      } else {
        const ok = await requireMutationAuth(
          request,
          reply,
          'quota.window.reset',
          PERMISSIONS.QUOTAS_WRITE,
        );
        if (!ok) {
          return;
        }
        if (existing.tenantId !== auth.namespaceId) {
          await auditDenied(auth, 'quota.window.reset', 'cross_tenant_denied', {
            targetId: existing.policyId,
          });
          return sendForbidden(reply, PERMISSIONS.QUOTAS_WRITE);
        }
      }

      const reason =
        request.body && typeof request.body === 'object' && typeof request.body.reason === 'string'
          ? request.body.reason
          : 'admin_manual_reset';
      const nowMs = now();
      const balance = await engine!.resetWindow({
        policyId: existing.policyId,
        actorId: auth.userId,
        reason,
        nowMs,
      });
      await writeQuotaAuditEvent(docs, {
        event: 'quota.window.reset',
        outcome: 'success',
        tenantId: auth.namespaceId,
        actorId: auth.userId,
        projectId: existing.projectId,
        targetId: existing.policyId,
        details: {
          resetGeneration: String(balance.resetGeneration),
          windowBucketKey: balance.windowBucketKey,
          reason,
        },
        nowMs,
      });
      return reply.send({
        ok: true,
        data: { policyId: existing.policyId, resetGeneration: balance.resetGeneration, balance },
      });
    },
  );

  const resolveBoostDeltaCanonical = (
    policy: QuotaPolicyRecord,
    body: { deltaCanonical?: string; deltaUsd?: string | number; percent?: number },
  ): { ok: true; value: string } | { ok: false; message: string } => {
    if (body.percent !== undefined) {
      if (
        typeof body.percent !== 'number' ||
        !Number.isFinite(body.percent) ||
        body.percent <= 0 ||
        body.percent > 1000
      ) {
        return {
          ok: false,
          message: 'Boost percent must be a finite number in (0, 1000].',
        };
      }
      const baseLimit = parseBigIntString(policy.limitCanonical, 'limitCanonical');
      const delta = (baseLimit * BigInt(Math.round(body.percent * 100))) / 10000n;
      if (delta <= 0n) {
        return {
          ok: false,
          message: 'Computed boost delta from percent must be strictly positive.',
        };
      }
      return { ok: true, value: delta.toString() };
    }
    const parsedDelta = parseQuotaLimitCanonical(
      policy.metric,
      body.deltaCanonical,
      body.deltaUsd,
    );
    if (!parsedDelta.ok || parseBigIntString(parsedDelta.value, 'deltaCanonical') <= 0n) {
      return {
        ok: false,
        message: parsedDelta.ok
          ? 'Boost delta must be strictly positive.'
          : parsedDelta.message,
      };
    }
    return parsedDelta;
  };

  app.post<{
    Params: { policyId: string };
    Body: { deltaCanonical?: string; deltaUsd?: string | number; percent?: number; expiresAtMs?: number; reason?: string };
  }>('/api/v1/admin/quotas/:policyId/boost', { config: { authScope: 'organization', ux: 'raw' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401);
    }
    if (!(await ensureQuotaReady(reply))) {
      return;
    }
    const existing = (
      await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
        policyId: request.params.policyId,
      })
    )[0];
    if (!existing || existing.archivedAtMs !== undefined) {
      return reply.code(404).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: `Quota policy "${request.params.policyId}" not found.`,
        }),
      });
    }

    if (existing.scopeType === 'installation') {
      if (
        !(await enforceInstallationOperator(
          request,
          reply,
          'quota.policy.boost',
          existing.policyId,
        ))
      ) {
        return;
      }
      if (!(await checkCsrfWithAudit(request, reply, 'quota.policy.boost'))) {
        return;
      }
    } else {
      const ok = await requireMutationAuth(
        request,
        reply,
        'quota.policy.boost',
        PERMISSIONS.QUOTAS_WRITE,
      );
      if (!ok) {
        return;
      }
      if (existing.tenantId !== auth.namespaceId) {
        await auditDenied(auth, 'quota.policy.boost', 'cross_tenant_denied', {
          targetId: existing.policyId,
        });
        return sendForbidden(reply, PERMISSIONS.QUOTAS_WRITE);
      }
    }

    const body = request.body ?? {};
    const parsedDelta = resolveBoostDeltaCanonical(existing, body);
    if (!parsedDelta.ok) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: parsedDelta.message,
        }),
      });
    }

    const nowMs = now();
    const policy = await engine!.grantBoost({
      policyId: existing.policyId,
      deltaCanonical: parsedDelta.value,
      ...(typeof body.expiresAtMs === 'number' ? { expiresAtMs: body.expiresAtMs } : {}),
      actorId: auth.userId,
      reason: typeof body.reason === 'string' ? body.reason : 'admin_boost',
      nowMs,
    });
    await writeQuotaAuditEvent(docs, {
      event: 'quota.policy.boosted',
      outcome: 'success',
      tenantId: auth.namespaceId,
      actorId: auth.userId,
      projectId: existing.projectId,
      targetId: existing.policyId,
      details: {
        deltaCanonical: parsedDelta.value,
        ...(body.percent !== undefined ? { percent: String(body.percent) } : {}),
      },
      nowMs,
    });
    return reply.send({ ok: true, data: { policy } });
  });

  app.post<{ Params: { presetId: string } }>(
    '/api/v1/admin/quotas/presets/:presetId/preview',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (!(await checkPdp(auth, PERMISSIONS.QUOTAS_READ))) {
        await auditDenied(auth, 'quota.preset.preview', 'permission_denied', {
          permission: PERMISSIONS.QUOTAS_READ,
        });
        return sendForbidden(reply, PERMISSIONS.QUOTAS_READ);
      }
      if (!PRESET_IDS.has(request.params.presetId as QuotaPresetId)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: `Unknown quota preset: "${request.params.presetId}".`,
          }),
        });
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const preset = QUOTA_PRESETS[request.params.presetId as QuotaPresetId];
      const nowMs = now();
      const existing = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          installationId,
          tenantId: auth.namespaceId,
        })
      ).filter((p) => p.archivedAtMs === undefined);

      const diff = preset.policies.map((spec) => {
        const scopeKey = buildScopeKey({
          installationId,
          tenantId: auth.namespaceId,
          projectId: '_org',
          scopeType: spec.scopeType,
          scopeId: spec.scopeType === 'tenant' ? auth.namespaceId : '_default',
        });
        const match = existing.find((p) => p.scopeKey === scopeKey && p.metric === spec.metric);
        if (!match) {
          return { action: 'create' as const, scopeKey, before: null, after: spec };
        }
        const hasActiveBoost = Boolean(
          match.boost &&
          (match.boost.expiresAtMs === undefined || match.boost.expiresAtMs > nowMs),
        );
        const effectiveBeforeLimit = hasActiveBoost
          ? (
              parseBigIntString(match.limitCanonical, 'limitCanonical') +
              parseBigIntString(match.boost!.deltaCanonical, 'boost.deltaCanonical')
            ).toString()
          : match.limitCanonical;
        const unchanged =
          !hasActiveBoost &&
          match.mode === spec.mode &&
          match.window === spec.window &&
          match.limitCanonical === spec.limitCanonical;
        return {
          action: unchanged ? ('unchanged' as const) : ('update' as const),
          scopeKey,
          before: {
            policyId: match.policyId,
            mode: match.mode,
            window: match.window,
            limitCanonical: effectiveBeforeLimit,
          },
          after: spec,
        };
      });

      return reply.send({ ok: true, data: { preset, diff } });
    },
  );

  app.post<{ Params: { presetId: string } }>(
    '/api/v1/admin/quotas/presets/:presetId',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      const ok = await requireMutationAuth(
        request,
        reply,
        'quota.preset.apply',
        PERMISSIONS.QUOTAS_WRITE,
      );
      if (!ok) {
        return;
      }
      if (!PRESET_IDS.has(request.params.presetId as QuotaPresetId)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: `Unknown quota preset: "${request.params.presetId}".`,
          }),
        });
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const nowMs = now();
      const preRev = await getTenantRevision(ok.namespaceId);
      await docs!.transaction(async (tx) => {
        await saveTenantSnapshotInTx(tx, ok.namespaceId, preRev, nowMs);
      });

      const applied = await engine!.applyPreset({
        installationId,
        tenantId: ok.namespaceId,
        presetId: request.params.presetId as QuotaPresetId,
        actorId: ok.userId,
        nowMs,
      });

      return reply.send({ ok: true, data: applied });
    },
  );

  app.post<{ Body: { targetRevision?: number; targetSnapshot?: unknown } }>(
    '/api/v1/admin/quotas/undo',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      const ok = await requireMutationAuth(
        request,
        reply,
        'quota.policy.undo',
        PERMISSIONS.QUOTAS_WRITE,
      );
      if (!ok) {
        return;
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const body = request.body ?? {};
      if ('targetSnapshot' in body && body.targetSnapshot !== undefined) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'Caller-supplied targetSnapshot is not allowed; undo only restores server-saved policy revisions.',
          }),
        });
      }

      let targetSnapshot: QuotaPolicyRecord[] | undefined;

      if (typeof body.targetRevision === 'number') {
        const snap = (
          await docs!.find<QuotaPolicySnapshotDoc>(QUOTA_COLLECTIONS.policyRevisions, {
            revisionKey: `snapshot:ten:${ok.namespaceId}:${body.targetRevision}`,
          })
        )[0];
        targetSnapshot = snap?.snapshotPolicies;
      } else {
        const latest = (
          await docs!.find<QuotaPolicySnapshotDoc>(QUOTA_COLLECTIONS.policyRevisions, {
            revisionKey: `snapshot_latest:ten:${ok.namespaceId}`,
          })
        )[0];
        targetSnapshot = latest?.snapshotPolicies;
      }

      if (!targetSnapshot) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: 'No prior quota policy snapshot found to undo.',
          }),
        });
      }

      const restored = await engine!.undoPolicyRevision({
        installationId,
        tenantId: ok.namespaceId,
        targetSnapshot,
        actorId: ok.userId,
        nowMs: now(),
      });
      return reply.send({ ok: true, data: restored });
    },
  );

  app.post('/api/v1/admin/quotas/reconcile', { config: { authScope: 'organization', ux: 'raw' } }, async (request, reply) => {
    const ok = await requireMutationAuth(
      request,
      reply,
      'quota.reconcile',
      PERMISSIONS.QUOTAS_WRITE,
    );
    if (!ok) {
      return;
    }
    if (!(await ensureQuotaReady(reply))) {
      return;
    }

    const nowMs = now();
    const result = await engine!.sweepExpiredLeases(nowMs, {
      installationId,
      tenantId: ok.namespaceId,
    });
    const gauges = await engine!.reconcileGauges({
      installationId,
      tenantId: ok.namespaceId,
      actorId: ok.userId,
      nowMs,
    });
    const serializedGauges = {
      evaluatedAtMs: gauges.evaluatedAtMs,
      reconciled: gauges.reconciled.map((g) => ({
        ...g,
        previousCanonical: g.previousCanonical.toString(),
        actualCanonical: g.actualCanonical.toString(),
        deltaCanonical: g.deltaCanonical.toString(),
      })),
    };
    const alerts = deps.alertOutboxWorker
      ? await deps.alertOutboxWorker.dispatchPending({ tenantId: ok.namespaceId })
      : undefined;
    await writeQuotaAuditEvent(docs, {
      event: 'quota.reconcile',
      outcome: 'success',
      tenantId: ok.namespaceId,
      actorId: ok.userId,
      details: {
        expiredUnstarted: String(result.expiredUnstarted.length),
        movedToPendingReconciliation: String(result.movedToPendingReconciliation.length),
        finalizedConservativeCeiling: String(result.finalizedConservativeCeiling.length),
        reconciledGauges: String(gauges.reconciled.length),
        ...(alerts ? { alertsProcessed: String(alerts.processedAlerts) } : {}),
      },
      nowMs,
    });
    return reply.send({
      ok: true,
      data: { ...result, gauges: serializedGauges, ...(alerts ? { alerts } : {}) },
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // PROJECT ROUTES: /api/v1/projects/:projectId/quotas/*
  // ═════════════════════════════════════════════════════════════════════════

  const validateProjectParam = (projectId: string, reply: FastifyReply): boolean => {
    if (!isValidProjectId(projectId) || projectId === '_all' || projectId === '_org') {
      void reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: `Invalid projectId: "${projectId}".`,
        }),
      });
      return false;
    }
    return true;
  };

  app.get<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/quotas',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      const { projectId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      if (!(await checkPdp(auth, PERMISSIONS.QUOTAS_READ, projectId))) {
        await auditDenied(auth, 'quota.project.read', 'permission_denied', {
          projectId,
          permission: PERMISSIONS.QUOTAS_READ,
        });
        return sendForbidden(reply, PERMISSIONS.QUOTAS_READ);
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const nowMs = now();
      const projectPolicies = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          installationId,
          tenantId: auth.namespaceId,
          projectId,
        })
      ).filter((p) => p.archivedAtMs === undefined);

      const ceiling = projectPolicies.filter((p) => p.scopeType === 'project');
      const subLimits = projectPolicies.filter((p) =>
        PROJECT_ADMIN_MUTABLE_SCOPES.has(p.scopeType) || p.scopeType === 'user_default',
      );
      const receipts = await docs!.find<QuotaUsageReceiptRecord>(
        QUOTA_COLLECTIONS.usageReceipts,
        { installationId, tenantId: auth.namespaceId, projectId },
        { sort: { createdAt: -1 }, limit: DEFAULT_RECEIPTS_LIMIT },
      );
      const balances = await loadBalancesForPolicies(projectPolicies, receipts, nowMs);
      const boostRequests = await docs!.find<QuotaBoostRequestDoc>(
        QUOTA_COLLECTIONS.boostRequests,
        { installationId, tenantId: auth.namespaceId, projectId },
        { sort: { createdAt: -1 }, limit: 100 },
      );
      const pendingBoostRequests = boostRequests.filter((r) => r.status === 'pending');

      return reply.send({
        ok: true,
        data: {
          projectId,
          ceiling,
          subLimits,
          balances,
          pendingBoostRequests,
          boostRequests,
          volatileKvWarning,
          entityLabels: await resolveQuotaEntityLabels(
            docs!,
            auth.namespaceId,
            projectPolicies,
            boostRequests,
          ),
        },
      });
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/quotas',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const { projectId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      const auth = await requireMutationAuth(
        request,
        reply,
        'quota.project.policy.create',
        PERMISSIONS.QUOTAS_WRITE,
        { projectId },
      );
      if (!auth) {
        return;
      }
      const parsed = parseQuotaPolicyBody(request.body, projectId);
      if (!parsed.ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { message: parsed.message }),
        });
      }

      if (parsed.value.scopeType === 'installation') {
        if (
          !(await enforceInstallationOperator(
            request,
            reply,
            'quota.project.policy.create',
          ))
        ) {
          return;
        }
      } else if (parsed.value.projectId !== projectId) {
        await auditDenied(auth, 'quota.project.policy.create', 'cross_project_denied', {
          projectId,
          targetId: parsed.value.projectId,
        });
        return sendForbidden(
          reply,
          PERMISSIONS.QUOTAS_WRITE,
          'Cannot mutate quotas belonging to another project.',
        );
      } else if (!PROJECT_ADMIN_MUTABLE_SCOPES.has(parsed.value.scopeType)) {
        const hasOrgWrite = await checkPdp(auth, PERMISSIONS.QUOTAS_WRITE);
        if (!hasOrgWrite) {
          await auditDenied(auth, 'quota.project.policy.create', 'project_ceiling_forbidden', {
            projectId,
            permission: PERMISSIONS.QUOTAS_WRITE,
          });
          return sendForbidden(
            reply,
            PERMISSIONS.QUOTAS_WRITE,
            'Project admins may only mutate user, automation, or app sub-limits within their own project.',
          );
        }
      }

      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const nowMs = now();
      const policy = await docs!.transaction(async (tx) => {
        const saved = await upsertPolicyInTx(tx, auth.namespaceId, parsed.value, nowMs);
        await writeQuotaAuditEvent(
          docs,
          {
            event: 'quota.project.policy.upserted',
            outcome: 'success',
            tenantId: auth.namespaceId,
            actorId: auth.userId,
            projectId,
            targetId: saved.policyId,
            details: {
              scopeType: saved.scopeType,
              scopeKey: saved.scopeKey,
              metric: saved.metric,
              mode: saved.mode,
              limitCanonical: saved.limitCanonical,
            },
            nowMs,
          },
          tx,
        );
        return saved;
      });
      engine!.invalidatePolicyCache();

      return reply.code(201).send({ ok: true, data: { policy } });
    },
  );

  app.put<{ Params: { projectId: string; policyId: string } }>(
    '/api/v1/projects/:projectId/quotas/:policyId',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const { projectId, policyId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      const auth = await requireMutationAuth(
        request,
        reply,
        'quota.project.policy.update',
        PERMISSIONS.QUOTAS_WRITE,
        { projectId },
      );
      if (!auth) {
        return;
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const existing = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, { policyId })
      )[0];
      if (!existing || existing.archivedAtMs !== undefined) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Quota policy "${policyId}" not found.`,
          }),
        });
      }

      if (existing.tenantId !== auth.namespaceId || existing.projectId !== projectId) {
        await auditDenied(auth, 'quota.project.policy.update', 'cross_project_denied', {
          projectId,
          targetId: policyId,
        });
        return sendForbidden(
          reply,
          PERMISSIONS.QUOTAS_WRITE,
          'Cannot mutate quotas belonging to another project or tenant.',
        );
      }

      const rawBody =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const nextScopeType = (rawBody.scopeType ?? existing.scopeType) as QuotaScopeType;
      const isCeilingMutation =
        !PROJECT_ADMIN_MUTABLE_SCOPES.has(existing.scopeType) ||
        !PROJECT_ADMIN_MUTABLE_SCOPES.has(nextScopeType);
      if (isCeilingMutation) {
        const hasOrgWrite = await checkPdp(auth, PERMISSIONS.QUOTAS_WRITE);
        if (!hasOrgWrite) {
          await auditDenied(auth, 'quota.project.policy.update', 'project_ceiling_forbidden', {
            projectId,
            targetId: policyId,
          });
          return sendForbidden(
            reply,
            PERMISSIONS.QUOTAS_WRITE,
            'Project admins cannot raise or mutate project/tenant/installation ceilings.',
          );
        }
      }

      const parsed = parseQuotaPolicyBody(
        {
          scopeType: nextScopeType,
          scopeId: rawBody.scopeId ?? existing.scopeId,
          projectId: existing.projectId,
          resource: rawBody.resource ?? existing.resource,
          metric: rawBody.metric ?? existing.metric,
          window: rawBody.window ?? existing.window,
          mode: rawBody.mode ?? existing.mode,
          ...(rawBody.limitUsd !== undefined
            ? { limitUsd: rawBody.limitUsd }
            : { limitCanonical: rawBody.limitCanonical ?? existing.limitCanonical }),
          thresholdsPct: rawBody.thresholdsPct ?? existing.thresholdsPct,
          unpricedModelPolicy: rawBody.unpricedModelPolicy ?? existing.unpricedModelPolicy,
          ...(rawBody.maxFallbackRatePer1MUsd !== undefined
            ? { maxFallbackRatePer1MUsd: rawBody.maxFallbackRatePer1MUsd }
            : existing.maxFallbackRatePer1MUsd !== undefined
              ? { maxFallbackRatePer1MUsd: existing.maxFallbackRatePer1MUsd }
              : {}),
        },
        projectId,
      );
      if (!parsed.ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { message: parsed.message }),
        });
      }

      const nowMs = now();
      const updated = await docs!.transaction(async (tx) => {
        const rev = await bumpTenantRevision(tx, auth.namespaceId, nowMs);
        const shouldClearBoost =
          existing.boost !== undefined &&
          (existing.window !== parsed.value.window ||
            existing.metric !== parsed.value.metric ||
            existing.limitCanonical !== parsed.value.limitCanonical);
        const saved = (await tx.updateById<QuotaPolicyRecord>(
          QUOTA_COLLECTIONS.policies,
          existing.id,
          {
            $set: {
              resource: parsed.value.resource,
              metric: parsed.value.metric,
              window: parsed.value.window,
              mode: parsed.value.mode,
              limitCanonical: parsed.value.limitCanonical,
              thresholdsPct: [...parsed.value.thresholdsPct],
              unpricedModelPolicy: parsed.value.unpricedModelPolicy,
              ...(parsed.value.maxFallbackRatePer1MUsd !== undefined
                ? { maxFallbackRatePer1MUsd: parsed.value.maxFallbackRatePer1MUsd }
                : {}),
              revision: rev,
            },
            ...(shouldClearBoost ? { $unset: { boost: 1 } } : {}),
          },
        ))!;
        await writeQuotaAuditEvent(
          docs,
          {
            event: 'quota.project.policy.updated',
            outcome: 'success',
            tenantId: auth.namespaceId,
            actorId: auth.userId,
            projectId,
            targetId: saved.policyId,
            details: { limitCanonical: saved.limitCanonical, mode: saved.mode, revision: String(rev) },
            nowMs,
          },
          tx,
        );
        return saved;
      });
      engine!.invalidatePolicyCache();

      return reply.send({ ok: true, data: { policy: updated } });
    },
  );

  app.delete<{ Params: { projectId: string; policyId: string } }>(
    '/api/v1/projects/:projectId/quotas/:policyId',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const { projectId, policyId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      const auth = await requireMutationAuth(
        request,
        reply,
        'quota.project.policy.delete',
        PERMISSIONS.QUOTAS_WRITE,
        { projectId },
      );
      if (!auth) {
        return;
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const existing = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, { policyId })
      )[0];
      if (!existing || existing.archivedAtMs !== undefined) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Quota policy "${policyId}" not found.`,
          }),
        });
      }
      if (existing.tenantId !== auth.namespaceId || existing.projectId !== projectId) {
        await auditDenied(auth, 'quota.project.policy.delete', 'cross_project_denied', {
          projectId,
          targetId: policyId,
        });
        return sendForbidden(reply, PERMISSIONS.QUOTAS_WRITE, 'Cross-project delete denied.');
      }
      if (!PROJECT_ADMIN_MUTABLE_SCOPES.has(existing.scopeType)) {
        const hasOrgWrite = await checkPdp(auth, PERMISSIONS.QUOTAS_WRITE);
        if (!hasOrgWrite) {
          await auditDenied(auth, 'quota.project.policy.delete', 'project_ceiling_forbidden', {
            projectId,
            targetId: policyId,
          });
          return sendForbidden(
            reply,
            PERMISSIONS.QUOTAS_WRITE,
            'Project admins cannot delete project/tenant/installation ceilings.',
          );
        }
      }

      const nowMs = now();
      await docs!.transaction(async (tx) => {
        const rev = await bumpTenantRevision(tx, auth.namespaceId, nowMs);
        await tx.updateById<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, existing.id, {
          $set: { archivedAtMs: nowMs, revision: rev },
        });
        await writeQuotaAuditEvent(
          docs,
          {
            event: 'quota.project.policy.deleted',
            outcome: 'success',
            tenantId: auth.namespaceId,
            actorId: auth.userId,
            projectId,
            targetId: existing.policyId,
            details: { revision: String(rev) },
            nowMs,
          },
          tx,
        );
      });
      engine!.invalidatePolicyCache();

      return reply.send({ ok: true });
    },
  );

  app.post<{ Params: { projectId: string; policyId: string }; Body: { reason?: string } }>(
    '/api/v1/projects/:projectId/quotas/:policyId/reset-window',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const { projectId, policyId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      const auth = await requireMutationAuth(
        request,
        reply,
        'quota.project.window.reset',
        PERMISSIONS.QUOTAS_WRITE,
        { projectId },
      );
      if (!auth) {
        return;
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const existing = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, { policyId })
      )[0];
      if (!existing || existing.archivedAtMs !== undefined) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Quota policy "${policyId}" not found.`,
          }),
        });
      }
      if (existing.tenantId !== auth.namespaceId || existing.projectId !== projectId) {
        await auditDenied(auth, 'quota.project.window.reset', 'cross_project_denied', {
          projectId,
          targetId: policyId,
        });
        return sendForbidden(reply, PERMISSIONS.QUOTAS_WRITE, 'Cross-project reset denied.');
      }
      if (!PROJECT_ADMIN_MUTABLE_SCOPES.has(existing.scopeType)) {
        const hasOrgWrite = await checkPdp(auth, PERMISSIONS.QUOTAS_WRITE);
        if (!hasOrgWrite) {
          await auditDenied(auth, 'quota.project.window.reset', 'project_ceiling_forbidden', {
            projectId,
            targetId: policyId,
          });
          return sendForbidden(
            reply,
            PERMISSIONS.QUOTAS_WRITE,
            'Project admins cannot reset project/tenant/installation ceiling windows.',
          );
        }
      }

      const nowMs = now();
      const reason =
        request.body && typeof request.body === 'object' && typeof request.body.reason === 'string'
          ? request.body.reason
          : 'project_manual_reset';
      const balance = await engine!.resetWindow({
        policyId: existing.policyId,
        actorId: auth.userId,
        reason,
        nowMs,
      });
      await writeQuotaAuditEvent(docs, {
        event: 'quota.project.window.reset',
        outcome: 'success',
        tenantId: auth.namespaceId,
        actorId: auth.userId,
        projectId,
        targetId: existing.policyId,
        details: { resetGeneration: String(balance.resetGeneration), reason },
        nowMs,
      });
      return reply.send({
        ok: true,
        data: { policyId: existing.policyId, resetGeneration: balance.resetGeneration, balance },
      });
    },
  );

  app.post<{
    Params: { projectId: string; policyId: string };
    Body: { deltaCanonical?: string; deltaUsd?: string | number; percent?: number; expiresAtMs?: number; reason?: string };
  }>(
    '/api/v1/projects/:projectId/quotas/:policyId/boost',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const { projectId, policyId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      const auth = await requireMutationAuth(
        request,
        reply,
        'quota.project.policy.boost',
        PERMISSIONS.QUOTAS_WRITE,
        { projectId },
      );
      if (!auth) {
        return;
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const existing = (
        await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, { policyId })
      )[0];
      if (!existing || existing.archivedAtMs !== undefined) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Quota policy "${policyId}" not found.`,
          }),
        });
      }
      if (existing.tenantId !== auth.namespaceId || existing.projectId !== projectId) {
        await auditDenied(auth, 'quota.project.policy.boost', 'cross_project_or_tenant_denied', {
          projectId,
          targetId: policyId,
        });
        return sendForbidden(reply, PERMISSIONS.QUOTAS_WRITE, 'Cross-project or cross-tenant policy boost denied.');
      }
      if (!PROJECT_ADMIN_MUTABLE_SCOPES.has(existing.scopeType)) {
        const hasOrgWrite = await checkPdp(auth, PERMISSIONS.QUOTAS_WRITE);
        if (!hasOrgWrite) {
          await auditDenied(auth, 'quota.project.policy.boost', 'project_ceiling_forbidden', {
            projectId,
            targetId: policyId,
            permission: PERMISSIONS.QUOTAS_WRITE,
          });
          return sendForbidden(
            reply,
            PERMISSIONS.QUOTAS_WRITE,
            'Project admins may only boost user, automation, or app sub-limits within their own project.',
          );
        }
      }

      const body = request.body ?? {};
      const parsedDelta = resolveBoostDeltaCanonical(existing, body);
      if (!parsedDelta.ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: parsedDelta.message,
          }),
        });
      }

      const nowMs = now();
      const policy = await engine!.grantBoost({
        policyId: existing.policyId,
        deltaCanonical: parsedDelta.value,
        ...(typeof body.expiresAtMs === 'number' ? { expiresAtMs: body.expiresAtMs } : {}),
        actorId: auth.userId,
        reason: typeof body.reason === 'string' ? body.reason : 'project_boost',
        nowMs,
      });
      await writeQuotaAuditEvent(docs, {
        event: 'quota.project.policy.boosted',
        outcome: 'success',
        tenantId: auth.namespaceId,
        actorId: auth.userId,
        projectId,
        targetId: existing.policyId,
        details: {
          deltaCanonical: parsedDelta.value,
          ...(body.percent !== undefined ? { percent: String(body.percent) } : {}),
        },
        nowMs,
      });
      return reply.send({ ok: true, data: { policy } });
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/quotas/reconcile',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const { projectId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      const auth = await requireMutationAuth(
        request,
        reply,
        'quota.project.reconcile',
        PERMISSIONS.QUOTAS_WRITE,
        { projectId },
      );
      if (!auth) {
        return;
      }
      if (!(await ensureQuotaReady(reply))) {
        return;
      }

      const nowMs = now();
      const result = await engine!.sweepExpiredLeases(nowMs, {
        installationId,
        tenantId: auth.namespaceId,
        projectId,
      });
      const gauges = await engine!.reconcileGauges({
        installationId,
        tenantId: auth.namespaceId,
        projectId,
        actorId: auth.userId,
        nowMs,
      });
      const serializedGauges = {
        evaluatedAtMs: gauges.evaluatedAtMs,
        reconciled: gauges.reconciled.map((g) => ({
          ...g,
          previousCanonical: g.previousCanonical.toString(),
          actualCanonical: g.actualCanonical.toString(),
          deltaCanonical: g.deltaCanonical.toString(),
        })),
      };
      await writeQuotaAuditEvent(docs, {
        event: 'quota.project.reconcile',
        outcome: 'success',
        tenantId: auth.namespaceId,
        actorId: auth.userId,
        projectId,
        details: {
          expiredUnstarted: String(result.expiredUnstarted.length),
          movedToPendingReconciliation: String(result.movedToPendingReconciliation.length),
          finalizedConservativeCeiling: String(result.finalizedConservativeCeiling.length),
          reconciledGauges: String(gauges.reconciled.length),
        },
        nowMs,
      });
      return reply.send({ ok: true, data: { ...result, gauges: serializedGauges } });
    },
  );

  // ── Boost requests workflow (coalescing, approve, decline, stale 409) ────

  app.post<{
    Params: { projectId: string };
    Body: {
      policyId?: string;
      requestedDeltaCanonical?: string;
      requestedDeltaUsd?: string | number;
      reason?: string;
    };
  }>('/api/v1/projects/:projectId/quotas/boost-requests', { config: { authScope: 'project', ux: 'raw' } }, async (request, reply) => {
    const { projectId } = request.params;
    if (!validateProjectParam(projectId, reply)) {
      return;
    }
    const auth = await requireMutationAuth(
      request,
      reply,
      'quota.boost_request.create',
      PERMISSIONS.PROJECTS_READ,
      { projectId, skipPdp: true },
    );
    if (!auth) {
      return;
    }
    const canRequestBoost =
      (await checkPdp(auth, PERMISSIONS.PROJECTS_READ, projectId)) ||
      (await checkPdp(auth, PERMISSIONS.QUOTAS_READ, projectId));
    if (!canRequestBoost) {
      await auditDenied(auth, 'quota.boost_request.create', 'permission_denied', {
        projectId,
        permission: PERMISSIONS.PROJECTS_READ,
      });
      return sendForbidden(reply, PERMISSIONS.PROJECTS_READ);
    }
    if (!(await ensureQuotaReady(reply))) {
      return;
    }

    const body = request.body ?? {};
    if (typeof body.policyId !== 'string' || body.policyId.trim().length === 0) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: 'policyId is required.',
        }),
      });
    }
    const rawPolicyId = body.policyId.trim();
    let policy = (
      await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
        policyId: rawPolicyId,
      })
    )[0];
    // Fallback resolution when caller supplies `${scopeType}:${resource}:${metric}` from KB_QUOTA_EXCEEDED details.
    if (!policy && rawPolicyId.includes(':')) {
      const parts = rawPolicyId.split(':');
      if (parts.length >= 3) {
        const [scopeType, resource, ...metricParts] = parts;
        const metric = metricParts.join(':');
        const candidates = await docs!.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          tenantId: auth.namespaceId,
          scopeType: scopeType as QuotaPolicyRecord['scopeType'],
          resource: resource as QuotaPolicyRecord['resource'],
          metric: metric as QuotaPolicyRecord['metric'],
        });
        const active = candidates.filter((p: QuotaPolicyRecord) => p.archivedAtMs === undefined);
        policy =
          active.find((p: QuotaPolicyRecord) => p.projectId === projectId) ??
          active.find((p: QuotaPolicyRecord) => p.projectId === '_org' && scopeType === 'tenant') ??
          active.find((p: QuotaPolicyRecord) => p.scopeType === 'user' && p.scopeId === auth.userId);
      }
    }
    if (!policy || policy.archivedAtMs !== undefined) {
      return reply.code(404).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: `Quota policy "${body.policyId}" not found.`,
        }),
      });
    }
    const isOwnTenantAncestor = policy.scopeType === 'tenant' && policy.projectId === '_org';
    if (policy.tenantId !== auth.namespaceId || (policy.projectId !== projectId && !isOwnTenantAncestor)) {
      await auditDenied(auth, 'quota.boost_request.create', 'cross_project_denied', {
        projectId,
        targetId: policy.policyId,
      });
      return sendForbidden(
        reply,
        PERMISSIONS.PROJECTS_READ,
        'Cannot request a boost for a policy in another project or tenant.',
      );
    }

    const parsedDelta = parseQuotaLimitCanonical(
      policy.metric,
      body.requestedDeltaCanonical,
      body.requestedDeltaUsd,
    );
    if (!parsedDelta.ok || parseBigIntString(parsedDelta.value, 'requestedDeltaCanonical') <= 0n) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: parsedDelta.ok
            ? 'requestedDeltaCanonical must be strictly positive.'
            : parsedDelta.message,
        }),
      });
    }
    const reason =
      typeof body.reason === 'string' && body.reason.trim().length > 0
        ? body.reason.trim()
        : 'Quota boost requested';

    const nowMs = now();
    const windowBucketKey = buildUtcWindowBucketKey(policy.window, nowMs);
    const nextResetIso = getNextUtcResetIso(policy.window, nowMs);
    const expiresAtMs =
      nextResetIso !== 'never' ? Date.parse(nextResetIso) : undefined;

    const outcome = await docs!.transaction(async (tx) => {
      const existingRows = await tx.find<QuotaBoostRequestDoc>(
        QUOTA_COLLECTIONS.boostRequests,
        {
          tenantId: auth.namespaceId,
          projectId,
          scopeKey: policy.scopeKey,
          metric: policy.metric,
          windowBucketKey,
          status: 'pending',
        },
      );
      const existing = existingRows[0];
      if (existing) {
        const currentDelta = parseBigIntString(
          existing.requestedDeltaCanonical,
          'requestedDeltaCanonical',
        );
        const nextDelta = parseBigIntString(parsedDelta.value, 'requestedDeltaCanonical');
        const mergedDelta = nextDelta > currentDelta ? nextDelta : currentDelta;
        const requesters = new Set(existing.requesterIds ?? [existing.requestedBy]);
        requesters.add(auth.userId);
        const updated = (await tx.updateById<QuotaBoostRequestDoc>(
          QUOTA_COLLECTIONS.boostRequests,
          existing.id,
          {
            $set: {
              requestedDeltaCanonical: mergedDelta.toString(),
              reason,
              coalescedCount: (existing.coalescedCount ?? 1) + 1,
              requesterIds: [...requesters],
              revision: existing.revision + 1,
            },
          },
        ))!;
        return { request: updated, coalesced: true as const };
      }

      const requestId = randomUUID();
      const created = await tx.insertOne<QuotaBoostRequestDoc>(
        QUOTA_COLLECTIONS.boostRequests,
        {
          requestId,
          installationId,
          tenantId: auth.namespaceId,
          projectId,
          policyId: policy.policyId,
          scopeType: policy.scopeType,
          scopeId: policy.scopeId,
          scopeKey: policy.scopeKey,
          resource: policy.resource,
          metric: policy.metric,
          windowBucketKey,
          requestedDeltaCanonical: parsedDelta.value,
          reason,
          requestedBy: auth.userId,
          requesterIds: [auth.userId],
          coalescedCount: 1,
          status: 'pending',
          revision: 1,
          ...(expiresAtMs !== undefined && Number.isFinite(expiresAtMs)
            ? { expiresAtMs }
            : {}),
        },
      );

      // Enqueue 1 Activity item for the pending boost request.
      const deliveryPrefix = `boost-req:${requestId}`;
      await tx.insertOne(QUOTA_COLLECTIONS.alertOutbox, {
        alertId: randomUUID(),
        eventName: 'quota.threshold_crossed',
        severity: 'info',
        installationId,
        tenantId: auth.namespaceId,
        projectId,
        scopeKey: policy.scopeKey,
        resource: policy.resource,
        metric: policy.metric,
        windowBucketKey,
        summary: `Boost requested (+${parsedDelta.value}) for ${policy.scopeType}:${policy.scopeId} on ${policy.metric}: ${reason}`,
        channels: {
          activity: {
            alertDeliveryId: `${deliveryPrefix}:activity`,
            status: 'pending',
            attempts: 0,
          },
        },
        occurredAtMs: nowMs,
      });

      await writeQuotaAuditEvent(
        docs,
        {
          event: 'quota.boost_request.created',
          outcome: 'success',
          tenantId: auth.namespaceId,
          actorId: auth.userId,
          projectId,
          targetId: requestId,
          details: { policyId: policy.policyId, requestedDeltaCanonical: parsedDelta.value },
          nowMs,
        },
        tx,
      );

      return { request: created, coalesced: false as const };
    });

    if (!outcome.coalesced && deps.alertOutboxWorker) {
      await deps.alertOutboxWorker.dispatchPending({ tenantId: auth.namespaceId }).catch(() => {});
    }

    return reply.code(outcome.coalesced ? 200 : 201).send({
      ok: true,
      data: outcome,
    });
  });

  const handleResolveBoostRequest = async (
    request: FastifyRequest<{ Params: { projectId: string; requestId: string }; Body?: { note?: string } }>,
    reply: FastifyReply,
    decision: 'approved' | 'declined',
  ) => {
    const { projectId, requestId } = request.params;
    if (!validateProjectParam(projectId, reply)) {
      return;
    }
    const event =
      decision === 'approved' ? 'quota.boost_request.approve' : 'quota.boost_request.decline';
    const auth = await requireMutationAuth(
      request,
      reply,
      event,
      PERMISSIONS.QUOTAS_WRITE,
      { projectId },
    );
    if (!auth) {
      return;
    }
    if (!(await ensureQuotaReady(reply))) {
      return;
    }

    const existing = (
      await docs!.find<QuotaBoostRequestDoc>(QUOTA_COLLECTIONS.boostRequests, { requestId })
    )[0];
    if (!existing) {
      return reply.code(404).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: `Boost request "${requestId}" not found.`,
        }),
      });
    }

    if (existing.scopeType === 'installation') {
      if (!(await enforceInstallationOperator(request, reply, event, requestId))) {
        return;
      }
    }

    if (existing.tenantId !== auth.namespaceId || existing.projectId !== projectId) {
      await auditDenied(auth, event, 'cross_project_denied', {
        projectId,
        targetId: requestId,
      });
      return sendForbidden(
        reply,
        PERMISSIONS.QUOTAS_WRITE,
        'Cannot resolve a boost request from another project or tenant.',
      );
    }

    if (!PROJECT_ADMIN_MUTABLE_SCOPES.has(existing.scopeType)) {
      const hasOrgWrite = await checkPdp(auth, PERMISSIONS.QUOTAS_WRITE);
      if (!hasOrgWrite) {
        await auditDenied(auth, event, 'project_ceiling_forbidden', {
          projectId,
          targetId: requestId,
        });
        return sendForbidden(
          reply,
          PERMISSIONS.QUOTAS_WRITE,
          'Project admins cannot approve or decline boosts for their own project ceiling.',
        );
      }
    }

    const nowMs = now();
    const txResult = await docs!.transaction(async (tx) => {
      const fresh = (
        await tx.find<QuotaBoostRequestDoc>(QUOTA_COLLECTIONS.boostRequests, { requestId })
      )[0];
      if (!fresh) {
        return { kind: 'not_found' as const };
      }

      const policy = (
        await tx.find<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, {
          policyId: fresh.policyId,
        })
      )[0];
      const currentBucket = policy
        ? buildUtcWindowBucketKey(policy.window, nowMs)
        : fresh.windowBucketKey;
      const isExpired =
        (fresh.expiresAtMs !== undefined && fresh.expiresAtMs <= nowMs) ||
        (Boolean(fresh.windowBucketKey) && fresh.windowBucketKey !== currentBucket);

      if (fresh.status !== 'pending' || isExpired) {
        if (fresh.status === 'pending' && isExpired) {
          await tx.updateById<QuotaBoostRequestDoc>(
            QUOTA_COLLECTIONS.boostRequests,
            fresh.id,
            {
              $set: {
                status: 'expired',
                revision: fresh.revision + 1,
                resolvedAtMs: nowMs,
              },
            },
          );
        }
        return {
          kind: 'stale' as const,
          status: isExpired && fresh.status === 'pending' ? 'expired' : fresh.status,
        };
      }

      const updatedReq = (await tx.updateOne<QuotaBoostRequestDoc>(
        QUOTA_COLLECTIONS.boostRequests,
        { requestId, status: 'pending', revision: fresh.revision },
        {
          $set: {
            status: decision,
            revision: fresh.revision + 1,
            resolvedBy: auth.userId,
            resolvedAtMs: nowMs,
          },
        },
      ))!;
      if (!updatedReq) {
        return { kind: 'stale' as const, status: 'already_resolved' };
      }

      if (decision === 'approved' && policy) {
        const rev = await bumpRevisionForScope(tx, policy.scopeType, policy.tenantId, nowMs);
        await tx.updateById<QuotaPolicyRecord>(QUOTA_COLLECTIONS.policies, policy.id, {
          $set: {
            boost: {
              deltaCanonical: fresh.requestedDeltaCanonical,
              grantedBy: auth.userId,
              grantedAtMs: nowMs,
              ...(fresh.expiresAtMs !== undefined ? { expiresAtMs: fresh.expiresAtMs } : {}),
              reason: fresh.reason,
            },
            revision: rev,
          },
        });
      }

      await writeQuotaAuditEvent(
        docs,
        {
          event: decision === 'approved' ? 'quota.boost_request.approved' : 'quota.boost_request.declined',
          outcome: 'success',
          tenantId: auth.namespaceId,
          actorId: auth.userId,
          projectId,
          targetId: requestId,
          details: {
            policyId: fresh.policyId,
            deltaCanonical: fresh.requestedDeltaCanonical,
          },
          nowMs,
        },
        tx,
      );

      return { kind: 'ok' as const, request: updatedReq };
    });

    if (txResult.kind === 'not_found') {
      return reply.code(404).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: `Boost request "${requestId}" not found.`,
        }),
      });
    }
    if (txResult.kind === 'stale') {
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_QUOTA_BOOST_REQUEST_STALE', {
          details: { requestId, status: txResult.status },
        }),
      });
    }
    if (decision === 'approved') {
      engine!.invalidatePolicyCache();
    }
    return reply.send({ ok: true, data: { request: txResult.request } });
  };

  app.post<{ Params: { projectId: string; requestId: string }; Body?: { note?: string } }>(
    '/api/v1/projects/:projectId/quotas/boost-requests/:requestId/approve',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => handleResolveBoostRequest(request, reply, 'approved'),
  );

  app.post<{ Params: { projectId: string; requestId: string }; Body?: { note?: string } }>(
    '/api/v1/projects/:projectId/quotas/boost-requests/:requestId/decline',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => handleResolveBoostRequest(request, reply, 'declined'),
  );

  // ── Storage breakdown & cleanup (effective PDP permissions matrix) ───────

  app.get<{ Params: { projectId: string }; Querystring: { prefix?: string } }>(
    '/api/v1/projects/:projectId/quotas/storage-breakdown',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      const { projectId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      const principal = toOperatorPrincipal(request);
      const effectivePermissions = await getEffectiveProjectPermissions(
        auth,
        principal,
        projectId,
      );
      const access = evaluateStorageCleanupAccess({ effectivePermissions });
      if (!access.canViewBreakdown) {
        await auditDenied(auth, 'quota.storage.breakdown', 'permission_denied', {
          projectId,
          permission: `${PERMISSIONS.PROJECTS_READ}|${PERMISSIONS.QUOTAS_READ}`,
        });
        return sendForbidden(
          reply,
          `${PERMISSIONS.PROJECTS_READ} or ${PERMISSIONS.QUOTAS_READ}`,
          'Storage breakdown requires effective projects:read or quotas:read on this project.',
        );
      }

      const rawPrefix = request.query?.prefix;
      if (rawPrefix !== undefined && !isValidCleanupPrefix(rawPrefix)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'Invalid storage prefix.',
          }),
        });
      }

      if (!deps.storageBreakdownProvider) {
        return reply.send({
          ok: true,
          data: {
            projectId,
            prefixes: [],
            totalBytes: '0',
            canDeletePrefixes: access.canDeletePrefixes,
            providerConfigured: false,
          },
        });
      }

      const breakdown = await deps.storageBreakdownProvider({
        tenantId: auth.namespaceId,
        projectId,
        ...(rawPrefix !== undefined ? { prefix: rawPrefix } : {}),
      });
      return reply.send({
        ok: true,
        data: {
          projectId,
          ...breakdown,
          canDeletePrefixes: access.canDeletePrefixes,
          providerConfigured: true,
        },
      });
    },
  );

  app.delete<{ Params: { projectId: string }; Body: { prefixes?: string[] } }>(
    '/api/v1/projects/:projectId/quotas/storage-prefixes',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request, reply) => {
      const { projectId } = request.params;
      if (!validateProjectParam(projectId, reply)) {
        return;
      }
      const auth = await requireMutationAuth(
        request,
        reply,
        'quota.storage.delete_prefixes',
        PERMISSIONS.PROJECTS_WRITE,
        { projectId, skipPdp: true },
      );
      if (!auth) {
        return;
      }

      const principal = toOperatorPrincipal(request);
      const effectivePermissions = await getEffectiveProjectPermissions(
        auth,
        principal,
        projectId,
      );
      const access = evaluateStorageCleanupAccess({ effectivePermissions });
      if (!access.canDeletePrefixes) {
        await auditDenied(auth, 'quota.storage.delete_prefixes', 'permission_denied', {
          projectId,
          permission: PERMISSIONS.PROJECTS_WRITE,
        });
        return sendForbidden(
          reply,
          PERMISSIONS.PROJECTS_WRITE,
          'Deleting storage prefixes requires effective projects:write on this project.',
        );
      }

      const prefixes = request.body?.prefixes;
      if (
        !Array.isArray(prefixes) ||
        prefixes.length === 0 ||
        prefixes.some((p) => !isValidCleanupPrefix(p))
      ) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'prefixes must be a non-empty array of valid relative storage prefixes.',
          }),
        });
      }

      const nowMs = now();
      const result = deps.storageDeletePrefixes
        ? await deps.storageDeletePrefixes({
            tenantId: auth.namespaceId,
            projectId,
            prefixes,
            actorId: auth.userId,
          })
        : { deletedPrefixes: [] as string[], reclaimedBytes: '0' };

      await writeQuotaAuditEvent(docs, {
        event: 'quota.storage.prefixes_deleted',
        outcome: 'success',
        tenantId: auth.namespaceId,
        actorId: auth.userId,
        projectId,
        details: {
          prefixCount: String(prefixes.length),
          reclaimedBytes: result.reclaimedBytes,
        },
        nowMs,
      });

      return reply.send({
        ok: true,
        data: {
          projectId,
          ...result,
          providerConfigured: Boolean(deps.storageDeletePrefixes),
        },
      });
    },
  );

  // ═════════════════════════════════════════════════════════════════════════
  // SELF ENDPOINT: /api/v1/account/quotas
  // ═════════════════════════════════════════════════════════════════════════

  app.get<{ Querystring: { projectId?: string } }>(
    '/api/v1/account/quotas',
    { config: { authScope: 'self', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (auth.source === 'host-runner') {
        return sendForbidden(reply, undefined, 'Host runner credentials cannot read account quotas.');
      }
      const queryProjectId = request.query?.projectId;
      if (queryProjectId !== undefined && !validateProjectParam(queryProjectId, reply)) {
        return;
      }
      if (queryProjectId !== undefined && deps.authEnabled) {
        const canReadProject = await checkPdp(auth, PERMISSIONS.PROJECTS_READ, queryProjectId);
        if (!canReadProject) {
          await auditDenied(auth, 'quota.account.read', 'project_read_denied', {
            projectId: queryProjectId,
            permission: PERMISSIONS.PROJECTS_READ,
          });
          return sendForbidden(
            reply,
            PERMISSIONS.PROJECTS_READ,
            `Caller does not have access to project "${queryProjectId}".`,
          );
        }
      }

      if (!engine) {
        return reply.send({
          ok: true,
          data: {
            items: [],
            parentHealth: 'healthy' as ParentQuotaHealth,
            volatileKvWarning,
            evaluatedAtMs: now(),
          },
        });
      }

      let appRecord: Awaited<ReturnType<PlatformAppsStore['findActiveById']>> = null;
      if (auth.source === 'platform-app') {
        const appId = auth.appId ?? auth.userId;
        appRecord = (await deps.platformApps?.findActiveById(appId, auth.namespaceId)) ?? null;
      }

      const effectiveAuth: AuthContext =
        queryProjectId !== undefined && auth.source !== 'platform-app'
          ? { ...auth, projectId: queryProjectId }
          : auth;

      const billing = buildGatewayBillingContext(effectiveAuth, {
        installationId,
        mode: deps.authEnabled ? 'secured' : 'local',
        operationId: String(request.id),
        appRecord: appRecord ?? undefined,
      });

      try {
        const status = await engine.getCallerStatus({ billing, nowMs: now() });
        // Redact any non-own fields defensively (zero company USD leakage).
        const ownItems = status.items.map((item) => ({
          scopeType: item.scopeType,
          scopeId: item.scopeId,
          resource: item.resource,
          metric: item.metric,
          window: item.window,
          mode: item.mode,
          effectiveLimit: item.effectiveLimit,
          settled: item.settled,
          held: item.held,
          available: item.available,
          providerMismatchDebt: item.providerMismatchDebt,
          policyOverage: item.policyOverage,
          percentUsed: item.percentUsed,
          resetsAt: item.resetsAt,
        }));
        return reply.send({
          ok: true,
          data: {
            items: ownItems,
            parentHealth: status.parentHealth,
            ...(status.volatileKvWarning ? { volatileKvWarning: true } : {}),
            evaluatedAtMs: status.evaluatedAtMs,
          },
        });
      } catch (err) {
        if (isQuotaExceededError(err)) {
          const envelope = 'envelope' in err ? err.envelope : err;
          return reply.code(429).send({ ok: false, error: envelope });
        }
        throw err;
      }
    },
  );

  // ═════════════════════════════════════════════════════════════════════════
  // MODEL & EMBEDDING PRICING CATALOG ROUTES (ADR-0076 Rev 11, S-505)
  // ═════════════════════════════════════════════════════════════════════════

  const pricingCatalog =
    deps.pricingCatalog ??
    (docs
      ? new PricingCatalogService({
          docs,
          installationId,
          now,
        })
      : undefined);

  const sendPricingError = (reply: FastifyReply, err: unknown): FastifyReply => {
    const envelope =
      typeof err === 'object' && err !== null && 'envelope' in err
        ? (err as { envelope: { code: string; message: string; hint?: string; details?: Record<string, unknown> } }).envelope
        : null;
    if (envelope?.code === 'KB_QUOTA_INVALID_PRICING_RATE') {
      return reply.code(400).send({ ok: false, error: envelope });
    }
    if (envelope?.code === 'KB_QUOTA_PRICING_PRECONDITION_FAILED') {
      return reply.code(412).send({ ok: false, error: envelope });
    }
    if (envelope?.code === 'KB_QUOTA_PRICING_REVISION_CONFLICT') {
      return reply.code(409).send({ ok: false, error: envelope });
    }
    throw err;
  };

  const parseIfMatchRevision = (request: FastifyRequest, bodyRevision?: string): string | undefined => {
    if (typeof bodyRevision === 'string' && bodyRevision.trim()) {
      return bodyRevision.trim().replace(/^"|"$/g, '').replace(/^pricing-/, '');
    }
    const header = request.headers['if-match'];
    if (typeof header === 'string' && header.trim()) {
      return header.trim().replace(/^"|"$/g, '').replace(/^pricing-/, '');
    }
    return undefined;
  };

  /**
   * Dedicated installation-wide pricing write authorization (ADR-0076 Rev 11, P0.7):
   * - `multiTenant === true`: strictly `enforceInstallationOperator`
   * - `local`: allowed
   * - `secured` single-tenant: human assurance + CSRF (cookie auth) + `platform-settings:write`
   *   (`project-admin`, `developer`, `viewer`, `kbl_pat_*`, `kbl_app_*` → 403 + audit)
   */
  const requirePricingWrite = async (
    request: FastifyRequest,
    reply: FastifyReply,
    event: string,
  ): Promise<boolean> => {
    const auth = request.authContext;
    if (!auth) {
      sendAuthError(reply, 401);
      return false;
    }
    if (!deps.authEnabled) {
      return true;
    }
    const principal = toOperatorPrincipal(request);
    if (multiTenant) {
      return enforceInstallationOperator(request, reply, event, 'pricing-catalog');
    }
    if (auth.source === 'platform-app' || auth.source === 'api-token' || !hasHumanAssurance(principal)) {
      await auditDenied(auth, event, 'human_assurance_required', { targetId: 'pricing-catalog' });
      sendForbidden(reply, PERMISSIONS.PLATFORM_SETTINGS_WRITE, 'Human operator session required to edit model pricing.');
      return false;
    }
    if (auth.source === 'browser-session' && !verifyCsrfForMutation(request)) {
      await auditDenied(auth, event, 'csrf_invalid', { targetId: 'pricing-catalog' });
      sendForbidden(reply, 'csrf', 'Invalid or missing CSRF token.');
      return false;
    }
    const allowed = await checkPdp(auth, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
    if (!allowed) {
      await auditDenied(auth, event, 'permission_denied', {
        permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE,
        targetId: 'pricing-catalog',
      });
      sendForbidden(reply, PERMISSIONS.PLATFORM_SETTINGS_WRITE, 'platform-settings:write permission required to edit model pricing.');
      return false;
    }
    return true;
  };

  const canActorWritePricing = async (request: FastifyRequest): Promise<boolean> => {
    const auth = request.authContext;
    if (!auth) {
      return false;
    }
    if (!deps.authEnabled) {
      return true;
    }
    const principal = toOperatorPrincipal(request);
    if (multiTenant) {
      return isInstallationOperator(principal, { multiTenant, installationOperatorIds });
    }
    if (auth.source === 'platform-app' || auth.source === 'api-token' || !hasHumanAssurance(principal)) {
      return false;
    }
    return checkPdp(auth, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
  };

  const verifyCsrfForMutation = (request: FastifyRequest): boolean => {
    const cookieHeader = request.headers.cookie ?? '';
    const cookies = new Map<string, string>();
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        cookies.set(part.slice(0, idx).trim(), decodeURIComponent(part.slice(idx + 1).trim()));
      }
    }
    const cookieToken = cookies.get(COOKIE_CSRF);
    const headerToken = request.headers['x-csrf-token'];
    if (!cookieToken || typeof headerToken !== 'string') {
      return !cookies.has(COOKIE_ACCESS);
    }
    return verifyCsrfToken(cookieToken, headerToken);
  };

  const recordPricingAudit = async (
    auth: AuthContext,
    event: string,
    details: Record<string, unknown>,
  ): Promise<void> => {
    await writeQuotaAuditEvent(docs, {
      event,
      outcome: 'success',
      tenantId: auth.namespaceId,
      actorId: auth.userId,
      actorType: auth.source === 'platform-app' ? 'app' : 'user',
      targetType: 'pricing-catalog',
      targetId: installationId,
      details,
      nowMs: now(),
    }).catch(() => {});
  };

  app.get(
    '/api/v1/admin/quotas/pricing',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      const principal = toOperatorPrincipal(request);
      const canSeeInst = isInstallationOperator(principal, {
        multiTenant,
        installationOperatorIds,
      });
      const canReadQuotas = await checkPdp(auth, PERMISSIONS.QUOTAS_READ);
      const canReadSettings = await checkPdp(auth, PERMISSIONS.PLATFORM_SETTINGS_READ);
      if (!canSeeInst && !canReadQuotas && !canReadSettings) {
        await auditDenied(auth, 'quota.pricing.read', 'permission_denied', {
          permission: PERMISSIONS.QUOTAS_READ,
        });
        return sendForbidden(reply, PERMISSIONS.QUOTAS_READ);
      }
      if (!pricingCatalog) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Pricing catalog storage unavailable.',
          }),
        });
      }
      const list = await pricingCatalog.listEntries();
      const detectedUnpriced = await pricingCatalog.listUnpricedObservations(auth.namespaceId);
      const canWritePricing = await canActorWritePricing(request);
      reply.header('ETag', `"pricing-${list.catalogRevision}"`);
      return reply.send({
        ok: true,
        data: {
          ...list,
          canWritePricing,
          detectedUnpriced: detectedUnpriced.map((o) => ({
            observationId: o.observationId,
            resource: o.resource,
            providerKey: o.providerKey,
            model: o.model,
            outcome: o.outcome,
            count: o.count,
            firstSeenAtMs: o.firstSeenAtMs,
            lastSeenAtMs: o.lastSeenAtMs,
          })),
        },
      });
    },
  );

  app.get(
    '/api/v1/quotas/pricing/effective',
    { config: { authScope: 'self', ux: 'raw' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (!pricingCatalog) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Pricing catalog storage unavailable.',
          }),
        });
      }
      const query = (request.query ?? {}) as {
        resource?: PricingResource;
        provider?: string;
        model?: string;
      };
      if (query.resource && query.model) {
        if (query.resource !== 'llm' && query.resource !== 'embeddings') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'resource', value: String(query.resource), reason: 'Expected llm or embeddings.' },
            }),
          });
        }
        const explained = await pricingCatalog.explain({
          resource: query.resource,
          providerKey: query.provider,
          model: query.model,
        });
        return reply.send({ ok: true, data: explained });
      }
      const list = await pricingCatalog.listEntries();
      return reply.send({
        ok: true,
        data: {
          catalogRevision: list.catalogRevision,
          builtinCatalogVersion: list.builtinCatalogVersion,
          entries: list.entries.map((e) => ({
            resource: e.resource,
            providerKey: e.providerKey,
            modelPattern: e.modelPattern,
            isPattern: e.isPattern,
            source: e.source,
            isFree: e.isFree,
            ratesPer1MUsd: e.ratesPer1MUsd,
            sampleCostUsd: e.sampleCostUsd,
          })),
        },
      });
    },
  );

  app.post(
    '/api/v1/admin/quotas/pricing/preview',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      if (!(await requirePricingWrite(request, reply, 'quota.pricing.preview'))) {
        return;
      }
      if (!pricingCatalog) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Pricing catalog storage unavailable.',
          }),
        });
      }
      try {
        const body = (request.body ?? {}) as Record<string, unknown>;
        if (
          body.operation !== undefined &&
          body.operation !== 'upsert' &&
          body.operation !== 'delete' &&
          body.operation !== 'reset_all'
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'operation', value: String(body.operation), reason: 'Expected upsert, delete, or reset_all.' },
            }),
          });
        }
        if (body.resource !== undefined && body.resource !== 'llm' && body.resource !== 'embeddings') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'resource', value: String(body.resource), reason: 'Expected llm or embeddings.' },
            }),
          });
        }
        for (const field of ['providerKey', 'model', 'pattern'] as const) {
          if (body[field] !== undefined && typeof body[field] !== 'string') {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
                details: { field, value: String(body[field]), reason: 'Expected a string.' },
              }),
            });
          }
        }
        if (body.isFree !== undefined && typeof body.isFree !== 'boolean') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'isFree', value: String(body.isFree), reason: 'Expected a boolean.' },
            }),
          });
        }
        if (
          body.mode !== undefined &&
          body.mode !== 'remove_override' &&
          body.mode !== 'restore_builtin'
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'mode', value: String(body.mode), reason: 'Expected remove_override or restore_builtin.' },
            }),
          });
        }
        if (
          body.ratesPer1MUsd !== undefined &&
          (body.ratesPer1MUsd === null || typeof body.ratesPer1MUsd !== 'object' || Array.isArray(body.ratesPer1MUsd))
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'ratesPer1MUsd', value: String(body.ratesPer1MUsd), reason: 'Expected an object.' },
            }),
          });
        }
        const preview = await pricingCatalog.previewImpact({
          operation: (body.operation as 'upsert' | 'delete' | 'reset_all' | undefined) ?? 'upsert',
          resource: body.resource as PricingResource | undefined,
          providerKey: body.providerKey as string | undefined,
          model: body.model as string | undefined,
          pattern: body.pattern as string | undefined,
          isFree: body.isFree as boolean | undefined,
          ratesPer1MUsd: body.ratesPer1MUsd as SerializedPricingRatesPer1MUsd | undefined,
          mode: body.mode as DeletePricingMode | undefined,
        });
        return reply.send({ ok: true, data: preview });
      } catch (err) {
        return sendPricingError(reply, err);
      }
    },
  );

  app.put(
    '/api/v1/admin/quotas/pricing',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      if (!(await requirePricingWrite(request, reply, 'quota.pricing.updated'))) {
        return;
      }
      const auth = request.authContext!;
      if (!pricingCatalog) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Pricing catalog storage unavailable.',
          }),
        });
      }
      try {
        const body = (request.body ?? {}) as Record<string, unknown>;
        if (body.resource !== 'llm' && body.resource !== 'embeddings') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'resource', value: String(body.resource ?? ''), reason: 'Expected llm or embeddings.' },
            }),
          });
        }
        for (const field of ['providerKey', 'model', 'pattern', 'note', 'expectedRevision'] as const) {
          if (body[field] !== undefined && typeof body[field] !== 'string') {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
                details: { field, value: String(body[field]), reason: 'Expected a string.' },
              }),
            });
          }
        }
        if (body.isFree !== undefined && typeof body.isFree !== 'boolean') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'isFree', value: String(body.isFree), reason: 'Expected a boolean.' },
            }),
          });
        }
        if (
          body.ratesPer1MUsd !== undefined &&
          (body.ratesPer1MUsd === null || typeof body.ratesPer1MUsd !== 'object' || Array.isArray(body.ratesPer1MUsd))
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'ratesPer1MUsd', value: String(body.ratesPer1MUsd), reason: 'Expected an object.' },
            }),
          });
        }
        const saved = await pricingCatalog.upsertRule({
          resource: body.resource,
          providerKey: body.providerKey as string | undefined,
          model: body.model as string | undefined,
          pattern: body.pattern as string | undefined,
          isFree: body.isFree as boolean | undefined,
          ratesPer1MUsd: body.ratesPer1MUsd as SerializedPricingRatesPer1MUsd | undefined,
          note: body.note as string | undefined,
          expectedRevision: parseIfMatchRevision(request, body.expectedRevision as string | undefined),
          actorId: auth.userId,
        });
        await recordPricingAudit(auth, 'quota.pricing.updated', {
          catalogRevision: saved.catalogRevision,
          resource: saved.rule.resource,
          providerKey: saved.rule.providerKey,
          modelPattern: saved.rule.modelPattern,
          before: saved.before
            ? { isFree: saved.before.isFree, ratesPer1MUsd: saved.before.ratesPer1MUsd }
            : null,
          after: { isFree: saved.rule.isFree, ratesPer1MUsd: saved.rule.ratesPer1MUsd },
        });
        reply.header('ETag', `"pricing-${saved.catalogRevision}"`);
        return reply.send({ ok: true, data: saved });
      } catch (err) {
        return sendPricingError(reply, err);
      }
    },
  );

  app.delete(
    '/api/v1/admin/quotas/pricing',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      if (!(await requirePricingWrite(request, reply, 'quota.pricing.deleted'))) {
        return;
      }
      const auth = request.authContext!;
      if (!pricingCatalog) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Pricing catalog storage unavailable.',
          }),
        });
      }
      try {
        const body = (request.body ?? {}) as Record<string, unknown>;
        const query = (request.query ?? {}) as Record<string, unknown>;
        const resource = body.resource ?? query.resource;
        if (resource !== 'llm' && resource !== 'embeddings') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'resource', value: String(resource ?? ''), reason: 'Expected llm or embeddings.' },
            }),
          });
        }
        const rawMode = body.mode ?? query.mode;
        if (rawMode !== undefined && rawMode !== 'remove_override' && rawMode !== 'restore_builtin') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
              details: { field: 'mode', value: String(rawMode), reason: 'Expected remove_override or restore_builtin.' },
            }),
          });
        }
        const mode: DeletePricingMode = (rawMode as DeletePricingMode | undefined) ?? 'remove_override';
        for (const field of ['providerKey', 'model', 'pattern', 'expectedRevision'] as const) {
          const val = body[field] ?? query[field];
          if (val !== undefined && typeof val !== 'string') {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_QUOTA_INVALID_PRICING_RATE', {
                details: { field, value: String(val), reason: 'Expected a string.' },
              }),
            });
          }
        }
        const res = await pricingCatalog.deleteOrResetRule({
          resource,
          providerKey: (body.providerKey ?? query.providerKey) as string | undefined,
          model: (body.model ?? query.model) as string | undefined,
          pattern: (body.pattern ?? query.pattern) as string | undefined,
          mode,
          expectedRevision: parseIfMatchRevision(
            request,
            (body.expectedRevision ?? query.expectedRevision) as string | undefined,
          ),
          actorId: auth.userId,
        });
        await recordPricingAudit(auth, 'quota.pricing.deleted', {
          catalogRevision: res.catalogRevision,
          mode,
          resource,
          removed: res.removed
            ? {
                providerKey: res.removed.providerKey,
                modelPattern: res.removed.modelPattern,
                isFree: res.removed.isFree,
                ratesPer1MUsd: res.removed.ratesPer1MUsd,
              }
            : null,
          effectiveAfter: {
            source: res.effectiveAfter.source,
            isFree: res.effectiveAfter.isFree,
            ratesPer1MUsd: res.effectiveAfter.ratesPer1MUsd,
          },
        });
        reply.header('ETag', `"pricing-${res.catalogRevision}"`);
        return reply.send({ ok: true, data: res });
      } catch (err) {
        return sendPricingError(reply, err);
      }
    },
  );

  app.post(
    '/api/v1/admin/quotas/pricing/reset-all',
    { config: { authScope: 'organization', ux: 'raw' } },
    async (request, reply) => {
      if (!(await requirePricingWrite(request, reply, 'quota.pricing.reset_all'))) {
        return;
      }
      const auth = request.authContext!;
      if (!pricingCatalog) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Pricing catalog storage unavailable.',
          }),
        });
      }
      try {
        const body = (request.body ?? {}) as { expectedRevision?: string };
        const res = await pricingCatalog.resetAllOverrides({
          expectedRevision: parseIfMatchRevision(request, body.expectedRevision),
          actorId: auth.userId,
        });
        await recordPricingAudit(auth, 'quota.pricing.reset_all', {
          catalogRevision: res.catalogRevision,
          removedCount: res.removedCount,
        });
        reply.header('ETag', `"pricing-${res.catalogRevision}"`);
        return reply.send({ ok: true, data: res });
      } catch (err) {
        return sendPricingError(reply, err);
      }
    },
  );
}
