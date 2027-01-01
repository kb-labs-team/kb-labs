/**
 * @module @kb-labs/gateway-app/llm/budget-guard
 *
 * Quota governance helpers for AI Gateway and Unified Platform API routes
 * (ADR-0075 Rev 10). Replaces the legacy KV `$25/day` / `500k tokens/day` /
 * flat `$0.01/1K` budget guard with authoritative `QuotaGovernanceEngine`
 * reservations, billing-context attribution, and fail-closed `platform.llm`
 * model grant enforcement.
 */

import {
  QuotaGovernanceEngine,
  calculateExactPricingChargeFemto,
  computeHardInputCeilingFemto,
  normalizeDisjointLlmUsage,
  parseProviderCostUsdToFemto,
  resolveEmbeddingFemtoRate,
  resolveLlmFemtoRates,
  type BillingContext,
  type CanonicalUsageRecord,
  type ILogger,
  type PricingDecision,
  type PricingSource,
  type QuotaMetric,
  type QuotaReservationRecord,
  type QuotaResource,
  type QuotaUsageStatus,
  type UsagePricingConfig,
} from '@kb-labs/core-platform';
import type { IDocumentDatabase, IKVStore } from '@kb-labs/core-platform/adapters';
import { isConfirmedZeroLiabilityError } from '@kb-labs/core-retry';
import { platform } from '@kb-labs/core-runtime';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  isValidProjectId,
  type IPolicyDecisionPoint,
  type PlatformAppRecord,
  type UnifiedPolicyDecisionPoint,
} from '@kb-labs/gateway-auth';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { authContextToPrincipal } from '../auth/session-assurance.js';

export interface CreateGatewayQuotaEngineOptions {
  docs?: IDocumentDatabase;
  kv?: IKVStore;
  logger?: ILogger;
  now?: () => number;
  volatileKv?: boolean;
}

/**
 * Create a `QuotaGovernanceEngine` backed by an explicit or platform
 * `IDocumentDatabase`. Returns `undefined` when no document database is
 * available (zero hidden `$25/day` or `500k tokens/day` defaults).
 */
export function createGatewayQuotaEngine(
  options: CreateGatewayQuotaEngineOptions = {},
): QuotaGovernanceEngine | undefined {
  const platformView = platform as {
    documentDatabase?: IDocumentDatabase;
    kvStore?: IKVStore;
    logger?: ILogger;
  };
  const docs = options.docs ?? platformView.documentDatabase;
  if (!docs || typeof docs.transaction !== 'function' || docs.constructor?.name?.includes('NoOp')) {
    return undefined;
  }
  const kv = options.kv ?? platformView.kvStore;
  const logger = options.logger ?? platformView.logger;
  return new QuotaGovernanceEngine({
    docs,
    kv,
    logger,
    now: options.now,
    volatileKv: options.volatileKv ?? !kv,
  });
}

export interface BuildGatewayBillingContextOptions {
  installationId?: string;
  mode?: 'local' | 'secured';
  executionId?: string;
  operationId: string;
  appRecord?: Pick<PlatformAppRecord, 'appId' | 'tenantId' | 'projectId'>;
}

/**
 * Build canonical ADR-0075 `BillingContext` from verified gateway auth context.
 *
 * - Project-bound `platform-app`: `app:<id> (prj:<projectId>) -> project -> tenant -> installation`
 * - Org-wide `_platform` `platform-app`: `app:<id> (prj:_org) -> tenant -> installation`
 */
export function buildGatewayBillingContext(
  auth: AuthContext,
  options: BuildGatewayBillingContextOptions,
): BillingContext {
  const installationId = options.installationId ?? process.env.KB_INSTALLATION_ID ?? 'default';
  const mode = options.mode ?? 'secured';
  const executionId = options.executionId ?? options.operationId;

  if (auth.source === 'platform-app') {
    const appId = options.appRecord?.appId ?? auth.appId ?? auth.userId;
    const tenantId = options.appRecord?.tenantId ?? auth.namespaceId;
    const rawProjectId = options.appRecord?.projectId ?? auth.projectId ?? '_platform';
    const projectId =
      rawProjectId === '_platform' || rawProjectId === '_org' ? '_org' : rawProjectId;
    return {
      installationId,
      mode,
      tenantId,
      projectId,
      subjectKind: 'app',
      subjectId: appId,
      credentialKind: 'platform-app',
      credentialId: appId,
      executingPluginId: 'gateway',
      executionId,
      operationId: options.operationId,
      fundingClass: 'caller',
      settlementOwner: true,
    };
  }

  const rawProjectId = auth.projectId ?? '_org';
  const projectId =
    rawProjectId === '_platform' || rawProjectId === '_org' ? '_org' : rawProjectId;
  const isUser = auth.type === 'user';

  return {
    installationId,
    mode,
    tenantId: auth.namespaceId,
    projectId,
    subjectKind: isUser ? 'user' : 'service',
    subjectId: auth.userId,
    credentialKind: auth.source ?? (isUser ? 'user' : 'machine'),
    credentialId: auth.tokenId ?? auth.userId,
    executingPluginId: 'gateway',
    executionId,
    operationId: options.operationId,
    fundingClass: 'caller',
    settlementOwner: true,
  };
}

/**
 * Verify a `PlatformAppRecord` is non-null, unrevoked, and unexpired at `nowMs`.
 */
export function isPlatformAppRecordActive(
  record: PlatformAppRecord | null | undefined,
  nowMs: number = Date.now(),
): record is PlatformAppRecord {
  if (!record) {
    return false;
  }
  if (record.revokedAt !== undefined) {
    return false;
  }
  if (record.expiresAt !== undefined && record.expiresAt <= nowMs) {
    return false;
  }
  return true;
}

export type PlatformAppModelGrantResult =
  | { allowed: true }
  | { allowed: false; reason: string };

function isConcreteModelName(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== 'default';
}

/**
 * Fail-closed `platform.llm` model grant enforcement for `kbl_app_*` apps:
 * - missing / `false` / `models: []` -> denied (`403`)
 * - boolean `true` -> any concrete model allowed (`'default'` placeholder rejected)
 * - object `{ models: [...] }` -> primary and every fallback model MUST be in `models`,
 *   rejecting `'default'` placeholder (`403`, `0` upstream calls)
 */
export function evaluatePlatformAppLlmModelGrant(
  manifestPermissions: unknown,
  candidateModels: readonly string[],
): PlatformAppModelGrantResult {
  const platformPerms =
    manifestPermissions &&
    typeof manifestPermissions === 'object' &&
    'platform' in manifestPermissions &&
    (manifestPermissions as { platform?: unknown }).platform &&
    typeof (manifestPermissions as { platform?: unknown }).platform === 'object'
      ? ((manifestPermissions as { platform: Record<string, unknown> }).platform)
      : undefined;

  const llmGrant = platformPerms?.llm;
  if (llmGrant === undefined || llmGrant === null || llmGrant === false) {
    return { allowed: false, reason: 'Platform app lacks platform.llm permission.' };
  }

  for (const model of candidateModels) {
    if (!isConcreteModelName(model)) {
      return {
        allowed: false,
        reason: `Concrete LLM model required; placeholder or empty model "${String(model)}" is denied.`,
      };
    }
  }

  if (llmGrant === true) {
    return { allowed: true };
  }

  if (typeof llmGrant === 'object') {
    const models = (llmGrant as { models?: unknown }).models;
    if (!Array.isArray(models) || models.length === 0) {
      return {
        allowed: false,
        reason: 'Platform app platform.llm.models allowlist is empty; no models permitted.',
      };
    }
    const allowedSet = new Set(
      models.filter((m): m is string => isConcreteModelName(m)),
    );
    if (allowedSet.size === 0) {
      return {
        allowed: false,
        reason: 'Platform app platform.llm.models allowlist contains no concrete models.',
      };
    }
    if (candidateModels.length === 0) {
      return {
        allowed: false,
        reason: 'No concrete model resolved to verify against platform.llm.models allowlist.',
      };
    }
    for (const model of candidateModels) {
      if (!allowedSet.has(model)) {
        return {
          allowed: false,
          reason: `LLM model "${model}" is not permitted by platform.llm.models allowlist.`,
        };
      }
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: 'Platform app platform.llm permission declaration is invalid.',
  };
}

export function estimateTextTokens(text: string): number {
  return Math.max(1, Buffer.byteLength(text, 'utf8'));
}

export interface GatewayCostEstimate {
  isPriced: boolean;
  holdFemto: bigint;
  fallbackHoldTokens?: number;
  fallbackFemtoPerToken?: bigint;
  inputTokenBound: number;
  pricingDecision?: PricingDecision;
  llmRates?: Extract<ReturnType<typeof resolveLlmFemtoRates>, { isPriced: true }>;
  embeddingRateFemto?: bigint;
}

/**
 * Parse a provider-reported `costUsd` value (decimal string or finite number)
 * into exact `bigint` `femto_usd`. Preserves up to 15 fractional digits.
 */
export function parseProviderCostFemtoUsd(rawCost: unknown): bigint | undefined {
  if (typeof rawCost === 'string' || typeof rawCost === 'number') {
    return parseProviderCostUsdToFemto(rawCost)?.costFemto;
  }
  return undefined;
}

/**
 * Compute conservative UTF-8 byte-based `ai.cost_nano_usd` hold in `femto_usd`
 * using authoritative `PricingDecision` (when supplied) or legacy fallback.
 */
export function estimateGatewayCostHold(params: {
  resource: 'llm' | 'embeddings';
  model?: string;
  serializedRequest: string;
  messageCount: number;
  toolCount?: number;
  maxOutputTokens?: number;
  hasMultimodalOrBinary?: boolean;
  pricingConfig?: UsagePricingConfig;
  pricingDecision?: PricingDecision;
  mode?: 'hard' | 'warn';
}): GatewayCostEstimate {
  const maxOutputTokens = Math.max(0, Math.ceil(params.maxOutputTokens ?? 0));
  const toolCount = Math.max(0, params.toolCount ?? 0);
  const messageCount = Math.max(0, params.messageCount);

  if (params.pricingDecision) {
    const decision = params.pricingDecision;
    if (params.resource === 'embeddings') {
      const inputTokenBound = Math.max(1, Buffer.byteLength(params.serializedRequest, 'utf8'));
      if (!decision.isPriced) {
        return {
          isPriced: false,
          holdFemto: 0n,
          fallbackHoldTokens: inputTokenBound,
          inputTokenBound,
          pricingDecision: decision,
        };
      }
      const embRate = decision.isFree ? 0n : BigInt(decision.ratesFemto.uncachedInputFemtoPerToken);
      return {
        isPriced: true,
        holdFemto: BigInt(inputTokenBound) * embRate,
        inputTokenBound,
        pricingDecision: decision,
        embeddingRateFemto: embRate,
      };
    }

    if (!decision.isPriced) {
      const inputTokenBound =
        Buffer.byteLength(params.serializedRequest, 'utf8') +
        64 * (messageCount + toolCount + 1);
      return {
        isPriced: false,
        holdFemto: 0n,
        fallbackHoldTokens: inputTokenBound + maxOutputTokens,
        inputTokenBound,
        pricingDecision: decision,
      };
    }

    const rates = {
      uncachedInputFemtoPerToken: decision.isFree ? 0n : BigInt(decision.ratesFemto.uncachedInputFemtoPerToken),
      visibleOutputFemtoPerToken: decision.isFree ? 0n : BigInt(decision.ratesFemto.visibleOutputFemtoPerToken),
      cacheReadFemtoPerToken: decision.isFree ? 0n : BigInt(decision.ratesFemto.cacheReadFemtoPerToken),
      cacheWrite5mFemtoPerToken: decision.isFree ? 0n : BigInt(decision.ratesFemto.cacheWrite5mFemtoPerToken),
      cacheWrite1hFemtoPerToken: decision.isFree ? 0n : BigInt(decision.ratesFemto.cacheWrite1hFemtoPerToken),
      reasoningOutputFemtoPerToken: decision.isFree ? 0n : BigInt(decision.ratesFemto.reasoningOutputFemtoPerToken),
    };
    const ceiling = computeHardInputCeilingFemto({
      model: params.model ?? decision.resolvedModel ?? 'unknown',
      rates,
      canonicalSerializedRequest: params.serializedRequest,
      messageCount,
      toolCount,
      pinnedMaxTokens: maxOutputTokens,
      hasMultimodalOrBinary: params.hasMultimodalOrBinary,
      mode: params.mode ?? 'hard',
    });
    return {
      isPriced: true,
      holdFemto: decision.isFree ? 0n : ceiling.totalCeilingFemto,
      inputTokenBound: ceiling.inputTokenBound,
      pricingDecision: decision,
      llmRates: {
        isPriced: true,
        pricingSource: decision.source === 'builtin' ? 'builtin' : 'config',
        uncachedInputFemtoPerToken: rates.uncachedInputFemtoPerToken,
        visibleOutputFemtoPerToken: rates.visibleOutputFemtoPerToken,
        cacheReadFemtoPerToken: rates.cacheReadFemtoPerToken,
      },
    };
  }

  if (params.resource === 'embeddings') {
    const inputTokenBound = Math.max(1, Buffer.byteLength(params.serializedRequest, 'utf8'));
    const rate = resolveEmbeddingFemtoRate(params.model, params.pricingConfig);
    if (!rate.isPriced) {
      return {
        isPriced: false,
        holdFemto: 0n,
        fallbackHoldTokens: inputTokenBound,
        inputTokenBound,
      };
    }
    return {
      isPriced: true,
      holdFemto: BigInt(inputTokenBound) * rate.costFemtoPerToken,
      inputTokenBound,
      embeddingRateFemto: rate.costFemtoPerToken,
    };
  }

  const rates = resolveLlmFemtoRates(params.model, params.pricingConfig);
  if (!rates.isPriced) {
    const inputTokenBound =
      Buffer.byteLength(params.serializedRequest, 'utf8') +
      64 * (messageCount + toolCount + 1);
    return {
      isPriced: false,
      holdFemto: 0n,
      fallbackHoldTokens: inputTokenBound + maxOutputTokens,
      inputTokenBound,
    };
  }

  const ceiling = computeHardInputCeilingFemto({
    model: params.model ?? 'unknown',
    rates: {
      uncachedInputFemtoPerToken: rates.uncachedInputFemtoPerToken,
      visibleOutputFemtoPerToken: rates.visibleOutputFemtoPerToken,
      ...(rates.cacheReadFemtoPerToken !== undefined
        ? { cacheReadFemtoPerToken: rates.cacheReadFemtoPerToken }
        : {}),
    },
    canonicalSerializedRequest: params.serializedRequest,
    messageCount,
    toolCount,
    pinnedMaxTokens: maxOutputTokens,
    hasMultimodalOrBinary: params.hasMultimodalOrBinary,
    mode: params.mode ?? 'hard',
  });

  return {
    isPriced: true,
    holdFemto: ceiling.totalCeilingFemto,
    inputTokenBound: ceiling.inputTokenBound,
    llmRates: rates,
  };
}

export interface GatewaySettledCostDetails {
  settledFemto: bigint;
  effectiveSource?: PricingSource;
  reportedProviderCostFemto?: string;
}

/**
 * Compute settled `ai.cost_nano_usd` amount in `femto_usd` plus pricing source
 * and verbatim provider-reported cost evidence from an upstream response.
 */
export function computeGatewaySettledCostDetails(params: {
  resource: 'llm' | 'embeddings';
  response: unknown;
  estimate: GatewayCostEstimate;
  fallbackInputTokens: number;
  fallbackOutputTokens?: number;
}): GatewaySettledCostDetails {
  const respObj =
    params.response && typeof params.response === 'object'
      ? (params.response as Record<string, unknown>)
      : undefined;
  const usageObj =
    respObj?.usage && typeof respObj.usage === 'object'
      ? (respObj.usage as Record<string, unknown>)
      : undefined;
  const providerUsage =
    usageObj?.providerUsage && typeof usageObj.providerUsage === 'object'
      ? (usageObj.providerUsage as Record<string, unknown>)
      : undefined;
  const canonicalUsage =
    providerUsage?.canonicalUsage && typeof providerUsage.canonicalUsage === 'object'
      ? (providerUsage.canonicalUsage as Record<string, unknown>)
      : undefined;

  const rawProviderCost =
    (respObj?.costUsd as string | number | undefined) ??
    (canonicalUsage?.providerCostUsd as string | number | undefined) ??
    (providerUsage?.costUsd as string | number | undefined);

  if (params.estimate.pricingDecision) {
    if (params.resource === 'embeddings') {
      const rawTotal =
        typeof respObj?.totalTokens === 'number' && Number.isFinite(respObj.totalTokens)
          ? Math.max(0, Math.ceil(respObj.totalTokens))
          : typeof usageObj?.totalTokens === 'number' && Number.isFinite(usageObj.totalTokens)
            ? Math.max(0, Math.ceil(usageObj.totalTokens))
            : Math.max(0, Math.ceil(params.fallbackInputTokens));
      const calculated = calculateExactPricingChargeFemto({
        decision: params.estimate.pricingDecision,
        embeddingTokens: rawTotal,
        providerCostUsd: rawProviderCost,
      });
      if (
        !params.estimate.pricingDecision.isPriced &&
        calculated.effectiveSource !== 'provider' &&
        params.estimate.fallbackFemtoPerToken !== undefined &&
        params.estimate.fallbackFemtoPerToken > 0n
      ) {
        return {
          settledFemto:
            rawTotal > 0
              ? BigInt(rawTotal) * params.estimate.fallbackFemtoPerToken
              : params.estimate.holdFemto,
          effectiveSource: 'fallback_max',
          ...(calculated.reportedProviderCostFemto !== undefined
            ? { reportedProviderCostFemto: calculated.reportedProviderCostFemto }
            : {}),
        };
      }
      return calculated;
    }

    const disjoint = normalizeDisjointLlmUsage({
      promptTokens:
        typeof usageObj?.promptTokens === 'number'
          ? usageObj.promptTokens
          : params.fallbackInputTokens,
      completionTokens:
        typeof usageObj?.completionTokens === 'number'
          ? usageObj.completionTokens
          : (params.fallbackOutputTokens ?? 0),
      billablePromptTokens:
        typeof usageObj?.billablePromptTokens === 'number'
          ? usageObj.billablePromptTokens
          : undefined,
      cacheReadTokens:
        typeof usageObj?.cacheReadTokens === 'number' ? usageObj.cacheReadTokens : undefined,
      cacheWriteTokens:
        typeof usageObj?.cacheWriteTokens === 'number' ? usageObj.cacheWriteTokens : undefined,
      cacheWrite5mTokens:
        typeof usageObj?.cacheWrite5mTokens === 'number' ? usageObj.cacheWrite5mTokens : undefined,
      cacheWrite1hTokens:
        typeof usageObj?.cacheWrite1hTokens === 'number' ? usageObj.cacheWrite1hTokens : undefined,
      reasoningTokens:
        typeof usageObj?.reasoningTokens === 'number'
          ? usageObj.reasoningTokens
          : typeof usageObj?.reasoningOutputTokens === 'number'
            ? usageObj.reasoningOutputTokens
            : undefined,
      promptIncludesCacheRead:
        typeof usageObj?.promptIncludesCacheRead === 'boolean'
          ? usageObj.promptIncludesCacheRead
          : undefined,
      completionIncludesReasoning:
        typeof usageObj?.completionIncludesReasoning === 'boolean'
          ? usageObj.completionIncludesReasoning
          : undefined,
      providerUsage,
    });
    const calculated = calculateExactPricingChargeFemto({
      decision: params.estimate.pricingDecision,
      llmUsage: disjoint,
      providerCostUsd: rawProviderCost,
    });
    if (
      !params.estimate.pricingDecision.isPriced &&
      calculated.effectiveSource !== 'provider' &&
      params.estimate.fallbackFemtoPerToken !== undefined &&
      params.estimate.fallbackFemtoPerToken > 0n
    ) {
      const total =
        disjoint.uncachedInputTokens +
        disjoint.cachedReadTokens +
        disjoint.cacheWrite5mTokens +
        disjoint.cacheWrite1hTokens +
        disjoint.visibleOutputTokens +
        disjoint.reasoningOutputTokens;
      return {
        settledFemto:
          total > 0
            ? BigInt(total) * params.estimate.fallbackFemtoPerToken
            : params.estimate.holdFemto,
        effectiveSource: 'fallback_max',
        ...(calculated.reportedProviderCostFemto !== undefined
          ? { reportedProviderCostFemto: calculated.reportedProviderCostFemto }
          : {}),
      };
    }
    return calculated;
  }

  const explicitCost =
    parseProviderCostFemtoUsd(respObj?.costUsd) ??
    parseProviderCostFemtoUsd(canonicalUsage?.providerCostUsd) ??
    parseProviderCostFemtoUsd(providerUsage?.costUsd);
  if (explicitCost !== undefined) {
    return {
      settledFemto: explicitCost,
      effectiveSource: 'provider',
      reportedProviderCostFemto: explicitCost.toString(),
    };
  }

  if (params.resource === 'embeddings') {
    if (params.estimate.embeddingRateFemto !== undefined) {
      const rawTotal =
        typeof respObj?.totalTokens === 'number' && Number.isFinite(respObj.totalTokens)
          ? Math.max(0, Math.ceil(respObj.totalTokens))
          : typeof usageObj?.totalTokens === 'number' && Number.isFinite(usageObj.totalTokens)
            ? Math.max(0, Math.ceil(usageObj.totalTokens))
            : Math.max(0, Math.ceil(params.fallbackInputTokens));
      return { settledFemto: BigInt(rawTotal) * params.estimate.embeddingRateFemto };
    }
    if (params.estimate.fallbackFemtoPerToken !== undefined && params.estimate.fallbackFemtoPerToken > 0n) {
      const rawTotal =
        typeof respObj?.totalTokens === 'number' && Number.isFinite(respObj.totalTokens)
          ? Math.max(0, Math.ceil(respObj.totalTokens))
          : typeof usageObj?.totalTokens === 'number' && Number.isFinite(usageObj.totalTokens)
            ? Math.max(0, Math.ceil(usageObj.totalTokens))
            : Math.max(0, Math.ceil(params.fallbackInputTokens));
      return {
        settledFemto: BigInt(rawTotal) * params.estimate.fallbackFemtoPerToken,
        effectiveSource: 'fallback_max',
      };
    }
    return { settledFemto: 0n };
  }

  const rates = params.estimate.llmRates;
  if (!rates) {
    if (params.estimate.fallbackFemtoPerToken !== undefined && params.estimate.fallbackFemtoPerToken > 0n) {
      const promptTokens =
        typeof usageObj?.promptTokens === 'number' && Number.isFinite(usageObj.promptTokens)
          ? Math.max(0, Math.ceil(usageObj.promptTokens))
          : Math.max(0, Math.ceil(params.fallbackInputTokens));
      const completionTokens =
        typeof usageObj?.completionTokens === 'number' && Number.isFinite(usageObj.completionTokens)
          ? Math.max(0, Math.ceil(usageObj.completionTokens))
          : Math.max(0, Math.ceil(params.fallbackOutputTokens ?? 0));
      const totalTokens = promptTokens + completionTokens;
      return {
        settledFemto:
          totalTokens > 0
            ? BigInt(totalTokens) * params.estimate.fallbackFemtoPerToken
            : params.estimate.holdFemto,
        effectiveSource: 'fallback_max',
      };
    }
    return { settledFemto: 0n };
  }
  const promptTokens =
    typeof usageObj?.promptTokens === 'number' && Number.isFinite(usageObj.promptTokens)
      ? Math.max(0, Math.ceil(usageObj.promptTokens))
      : Math.max(0, Math.ceil(params.fallbackInputTokens));
  const completionTokens =
    typeof usageObj?.completionTokens === 'number' && Number.isFinite(usageObj.completionTokens)
      ? Math.max(0, Math.ceil(usageObj.completionTokens))
      : Math.max(0, Math.ceil(params.fallbackOutputTokens ?? 0));
  const cachedReadTokens =
    typeof usageObj?.cacheReadTokens === 'number' && Number.isFinite(usageObj.cacheReadTokens)
      ? Math.max(0, Math.min(promptTokens, Math.ceil(usageObj.cacheReadTokens)))
      : 0;
  const uncachedInputTokens = promptTokens - cachedReadTokens;
  const cacheRate = rates.cacheReadFemtoPerToken ?? rates.uncachedInputFemtoPerToken;

  return {
    settledFemto:
      BigInt(uncachedInputTokens) * rates.uncachedInputFemtoPerToken +
      BigInt(cachedReadTokens) * cacheRate +
      BigInt(completionTokens) * rates.visibleOutputFemtoPerToken,
  };
}

/**
 * Compute settled `ai.cost_nano_usd` amount in `femto_usd` from an upstream
 * response, preferring provider-reported `costUsd` (string or number).
 */
export function computeGatewaySettledCostFemto(params: {
  resource: 'llm' | 'embeddings';
  response: unknown;
  estimate: GatewayCostEstimate;
  fallbackInputTokens: number;
  fallbackOutputTokens?: number;
}): bigint {
  return computeGatewaySettledCostDetails(params).settledFemto;
}

export interface ActiveQuotaReservation {
  engine: QuotaGovernanceEngine;
  reservation: QuotaReservationRecord;
  metric?: QuotaMetric;
  dispatched?: boolean;
  fallbackFemtoPerToken?: bigint;
}

export interface AdmitGatewayReservationSpec {
  resource: QuotaResource;
  metric: QuotaMetric;
  requestedHoldFemto: bigint;
  pricingRevision: string;
  pricingDecision?: PricingDecision;
  model?: string;
  provider?: string;
  isPriced?: boolean;
  fallbackHoldTokens?: number | bigint;
  actorScopeType?: 'user' | 'automation' | 'app';
}

export async function admitAndDispatchGatewayReservations(input: {
  engine: QuotaGovernanceEngine;
  billing: BillingContext;
  specs: readonly AdmitGatewayReservationSpec[];
  now: () => number;
  verifyActiveCredential?: () => Promise<{ ok: boolean; status?: 401 | 403; reason?: string }>;
}): Promise<ActiveQuotaReservation[]> {
  const admitted: ActiveQuotaReservation[] = [];

  try {
    for (const spec of input.specs) {
      const res = await input.engine.admitAndReserve({
        billing: input.billing,
        resource: spec.resource,
        metric: spec.metric,
        requestedHoldFemto: spec.requestedHoldFemto,
        pricingRevision: spec.pricingDecision?.catalogRevision ?? spec.pricingRevision,
        ...(spec.pricingDecision ? { pricingDecision: spec.pricingDecision } : {}),
        model: spec.model,
        ...(spec.provider ? { provider: spec.provider } : {}),
        ...(spec.isPriced !== undefined ? { isPriced: spec.isPriced } : {}),
        ...(spec.fallbackHoldTokens !== undefined
          ? { fallbackHoldTokens: spec.fallbackHoldTokens }
          : {}),
        actorScopeType: spec.actorScopeType,
        nowMs: input.now(),
      });
      if (res.reservation) {
        admitted.push({
          engine: input.engine,
          reservation: res.reservation,
          metric: spec.metric,
          dispatched: false,
          ...(res.fallbackFemtoPerToken !== undefined
            ? { fallbackFemtoPerToken: res.fallbackFemtoPerToken }
            : {}),
        });
      }
    }

    for (const entry of admitted) {
      const dispatched = await input.engine.authorizeDispatchAttempt({
        reservationId: entry.reservation.reservationId,
        expectedOwnerEpoch: entry.reservation.ownerEpoch,
        expectedAttemptEpoch: entry.reservation.activeAttemptEpoch,
        nowMs: input.now(),
        verifyActiveCredential: input.verifyActiveCredential,
      });
      entry.reservation = dispatched;
      entry.dispatched = true;
    }

    return admitted;
  } catch (err) {
    await finalizeFailedQuotaReservations(admitted, err, 'admission_or_dispatch_failed', input.now());
    throw err;
  }
}

export async function authorizeRetryForReservations(
  reservations: readonly ActiveQuotaReservation[],
  nowMs?: number,
): Promise<void> {
  for (const entry of reservations) {
    const updated = await entry.engine.authorizeDispatchAttempt({
      reservationId: entry.reservation.reservationId,
      expectedOwnerEpoch: entry.reservation.ownerEpoch,
      expectedAttemptEpoch: entry.reservation.activeAttemptEpoch,
      isRetry: true,
      nowMs,
    });
    entry.reservation = updated;
    entry.dispatched = true;
  }
}

export async function settleActiveQuotaReservation(
  active: ActiveQuotaReservation | undefined,
  settledUnits: bigint,
  nowMs?: number,
  extra?: {
    usageStatus?: QuotaUsageStatus;
    reportedProviderCostFemto?: string;
    usage?: Partial<CanonicalUsageRecord>;
  },
): Promise<void> {
  if (!active) {
    return;
  }
  await active.engine.settleReservation({
    reservationId: active.reservation.reservationId,
    expectedState: 'dispatched',
    expectedOwnerEpoch: active.reservation.ownerEpoch,
    expectedAttemptEpoch: active.reservation.activeAttemptEpoch,
    settledFemto: settledUnits >= 0n ? settledUnits : 0n,
    ...(extra?.usageStatus ? { usageStatus: extra.usageStatus } : {}),
    ...(extra?.reportedProviderCostFemto !== undefined
      ? { reportedProviderCostFemto: extra.reportedProviderCostFemto }
      : {}),
    ...(extra?.usage ? { usage: extra.usage } : {}),
    nowMs,
  });
}

export async function markPendingReconciliationForReservations(
  reservations: readonly ActiveQuotaReservation[],
  reason: string,
  nowMs?: number,
): Promise<void> {
  for (const entry of reservations) {
    await entry.engine
      .markPendingReconciliation(
        entry.reservation.reservationId,
        entry.reservation.activeAttemptEpoch,
        reason,
        nowMs,
      )
      .catch(() => {});
  }
}

export async function settleAllActiveQuotaReservations(
  reservations: readonly ActiveQuotaReservation[],
  computeUnits: (entry: ActiveQuotaReservation) => bigint,
  nowMs?: number,
  logger?: ILogger,
  extraForEntry?: (
    entry: ActiveQuotaReservation,
  ) =>
    | {
        usageStatus?: QuotaUsageStatus;
        reportedProviderCostFemto?: string;
        usage?: Partial<CanonicalUsageRecord>;
      }
    | undefined,
): Promise<void> {
  for (const entry of reservations) {
    try {
      await settleActiveQuotaReservation(entry, computeUnits(entry), nowMs, extraForEntry?.(entry));
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'post_call_settlement_failed';
      logger?.warn('Quota settlement failed after upstream success; returning response to avoid double-billing', {
        reservationId: entry.reservation.reservationId,
        metric: entry.metric,
        error: reason,
      });
      await entry.engine
        .markPendingReconciliation(
          entry.reservation.reservationId,
          entry.reservation.activeAttemptEpoch,
          reason,
          nowMs,
        )
        .catch(() => {});
    }
  }
}

export async function releaseActiveQuotaReservation(
  active: ActiveQuotaReservation | undefined,
  reason: string,
  nowMs?: number,
): Promise<void> {
  if (!active) {
    return;
  }
  await active.engine.releaseZeroLiability(
    active.reservation.reservationId,
    active.reservation.activeAttemptEpoch,
    reason,
    nowMs,
  );
}

/**
 * Finalize active quota reservations after an error (P1-4):
 * - Before dispatch (`dispatched !== true`): `releaseZeroLiability`.
 * - After dispatch (`dispatched === true`): call `releaseZeroLiability` ONLY
 *   when `isConfirmedZeroLiabilityError(err)` is true AND no stream bytes/headers
 *   have been committed; for ambiguous 500s, timeouts, network resets, or
 *   mid-stream errors/aborts, call `markPendingReconciliation`.
 */
export async function finalizeFailedQuotaReservations(
  reservations: readonly ActiveQuotaReservation[],
  err: unknown,
  reason: string,
  nowMs?: number,
  options?: { headersSent?: boolean; streamedBytes?: number },
): Promise<void> {
  const midStream =
    options?.headersSent === true ||
    (options?.streamedBytes !== undefined && options.streamedBytes > 0);
  const confirmedZeroLiability = !midStream && isConfirmedZeroLiabilityError(err);

  for (const entry of reservations) {
    if (!entry.dispatched || confirmedZeroLiability) {
      await entry.engine.releaseZeroLiability(
        entry.reservation.reservationId,
        entry.reservation.activeAttemptEpoch,
        reason,
        nowMs,
      );
    } else {
      await entry.engine.markPendingReconciliation(
        entry.reservation.reservationId,
        entry.reservation.activeAttemptEpoch,
        reason,
        nowMs,
      );
    }
  }
}

export type ResolveHeaderScopedAuthContextResult =
  | { readonly ok: true; readonly auth: AuthContext }
  | {
      readonly ok: false;
      readonly status: 400 | 403;
      readonly code: 'KB_RUNTIME_INPUT_INVALID' | 'KB_AUTH_FORBIDDEN';
      readonly message: string;
    };

function hasUnifiedPdpCheck(
  pdp: IPolicyDecisionPoint | UnifiedPolicyDecisionPoint,
): pdp is UnifiedPolicyDecisionPoint {
  return typeof (pdp as UnifiedPolicyDecisionPoint).enumerateScopedPermissions === 'function';
}

/**
 * Resolve optional `x-kb-project-id` request header onto `auth` with strict
 * credential-binding and fail-closed PDP `projects:read` checks.
 */
export async function resolveHeaderScopedAuthContext(input: {
  auth: AuthContext;
  headers: Record<string, string | string[] | undefined>;
  securedMode: boolean;
  pdp?: IPolicyDecisionPoint | UnifiedPolicyDecisionPoint;
  appRecord?: Pick<PlatformAppRecord, 'projectId'> | null;
}): Promise<ResolveHeaderScopedAuthContextResult> {
  const rawHeader = input.headers['x-kb-project-id'];
  const rawValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const projectId = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!projectId) {
    return { ok: true, auth: input.auth };
  }
  if (!isValidProjectId(projectId) || projectId === '_all' || projectId === '_org' || projectId === '_platform') {
    return {
      ok: false,
      status: 400,
      code: 'KB_RUNTIME_INPUT_INVALID',
      message: 'Invalid x-kb-project-id header.',
    };
  }

  if (input.auth.source === 'platform-app') {
    const boundProjectId = input.appRecord?.projectId ?? input.auth.projectId;
    if (
      boundProjectId &&
      boundProjectId !== '_platform' &&
      boundProjectId !== '_org' &&
      boundProjectId !== projectId
    ) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Header x-kb-project-id does not match credential project scope.',
      };
    }
    return { ok: true, auth: input.auth };
  }

  if (input.auth.projectId && input.auth.projectId !== '_platform' && input.auth.projectId !== '_org') {
    if (input.auth.projectId !== projectId) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Header x-kb-project-id does not match credential project scope.',
      };
    }
    return { ok: true, auth: input.auth };
  }

  if (input.securedMode) {
    if (!input.pdp) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Project-scoped attribution requires a policy decision point.',
      };
    }
    const principal = authContextToPrincipal(input.auth);
    const allowed = hasUnifiedPdpCheck(input.pdp)
      ? (
          await input.pdp.authorize({
            principal,
            action: PERMISSIONS.PROJECTS_READ,
            resource: {
              type: 'project',
              id: projectId,
              tenantId: input.auth.namespaceId,
              projectId,
            },
          })
        ).allow
      : (
          await input.pdp.check(
            {
              userId: input.auth.userId,
              tenantId: input.auth.namespaceId,
              type: input.auth.type === 'machine' ? 'machine' : 'user',
            },
            PERMISSIONS.PROJECTS_READ,
            { type: 'project', id: projectId, tenantId: input.auth.namespaceId },
            { projectId, principal },
          )
        ).allow;
    if (!allowed) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: `Caller does not have access to project "${projectId}".`,
      };
    }
  }

  return { ok: true, auth: { ...input.auth, projectId } };
}
