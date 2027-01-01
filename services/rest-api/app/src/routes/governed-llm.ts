/**
 * @module @kb-labs/rest-api-app/routes/governed-llm
 *
 * Shared quota-governed helper for REST-side `platform.llm.complete()` callers
 * (`plugins.ts /ask`, `logs.ts /summarize`, `observability.ts /insights`, and
 * `daemon/incidents/incident-analyzer.ts`). Enforces both `llm.tokens` and
 * `ai.cost_nano_usd` through `QuotaGovernanceEngine` when a document database
 * is available, and uses `isConfirmedZeroLiabilityError` for post-dispatch
 * failure finalization (`P1-4`).
 */

import { randomUUID } from 'node:crypto';
import {
  ErrorEnvelopeError,
  QuotaGovernanceEngine,
  computeHardInputCeilingFemto,
  createErrorEnvelope,
  parseExactDecimalToFemtoUsd,
  resolveLlmFemtoRates,
  type BillingContext,
  type ILLM,
  type ILLMRouter,
  type LLMOptions,
  type LLMResponse,
  type UsagePricingConfig,
} from '@kb-labs/core-platform';
import type { IDocumentDatabase, IKVStore } from '@kb-labs/core-platform/adapters';
import { isConfirmedZeroLiabilityError } from '@kb-labs/core-retry';
import { platform } from '@kb-labs/core-runtime';
import { readForwardedIdentity } from '@kb-labs/gateway-contracts';
import type { IncomingHttpHeaders } from 'node:http';
import { isSecuredRestMode } from './operator-authorization.js';
import { getPlatformQuotaMetadata } from '@kb-labs/plugin-runtime';

export interface RunGovernedLlmCompleteInput {
  prompt: string;
  options?: LLMOptions;
  operation: string;
  headers?: IncomingHttpHeaders;
  fundingClass?: BillingContext['fundingClass'];
  quotaEngine?: QuotaGovernanceEngine;
  llm?: ILLM;
  installationId?: string;
  pricingConfig?: UsagePricingConfig;
  now?: () => number;
}

function getDefaultQuotaEngine(now?: () => number): QuotaGovernanceEngine | undefined {
  const view = platform as {
    documentDatabase?: IDocumentDatabase;
    kvStore?: IKVStore;
    logger?: typeof platform.logger;
  };
  if (
    !view.documentDatabase ||
    typeof view.documentDatabase.transaction !== 'function' ||
    view.documentDatabase.constructor?.name?.includes('NoOp')
  ) {
    return undefined;
  }
  return new QuotaGovernanceEngine({
    docs: view.documentDatabase,
    kv: view.kvStore,
    logger: view.logger,
    now,
    volatileKv: !view.kvStore,
  });
}

function resolveBillingContext(
  headers: IncomingHttpHeaders | undefined,
  operation: string,
  fundingClass: BillingContext['fundingClass'],
  installationId: string,
): BillingContext {
  const operationId = `${operation}-${randomUUID()}`;
  const isExplicitSystem = fundingClass === 'platform_system';
  if (headers && !isExplicitSystem) {
    const identity = readForwardedIdentity(headers, process.env.GATEWAY_INTERNAL_SECRET);
    if (identity.kind === 'identity') {
      const auth = identity.auth;
      const rawProject = auth.projectId ?? '_org';
      const projectId =
        rawProject === '_platform' || rawProject === '_org' ? '_org' : rawProject;
      const isApp = auth.source === 'platform-app';
      const isUser = auth.type === 'user';
      return {
        installationId,
        mode: 'secured',
        tenantId: auth.namespaceId,
        projectId,
        subjectKind: isApp ? 'app' : isUser ? 'user' : 'service',
        subjectId: isApp ? (auth.appId ?? auth.userId) : auth.userId,
        credentialKind: auth.source ?? (isUser ? 'user' : 'machine'),
        credentialId: auth.tokenId ?? auth.userId,
        executingPluginId: 'rest-api',
        executionId: operationId,
        operationId,
        fundingClass: fundingClass ?? 'caller',
        settlementOwner: true,
      };
    }
    if (isSecuredRestMode()) {
      throw new ErrorEnvelopeError(
        createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: 'llm:complete', requestStage: 'dispatch' },
          message: 'Missing or invalid forwarded identity for governed LLM call in secured mode.',
        }),
      );
    }
  }
  if (!isExplicitSystem && isSecuredRestMode()) {
    throw new ErrorEnvelopeError(
      createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: 'llm:complete', requestStage: 'dispatch' },
        message: 'Caller identity is required for governed LLM call in secured mode.',
      }),
    );
  }
  return {
    installationId,
    mode: isSecuredRestMode() ? 'secured' : 'local',
    tenantId: 'local',
    projectId: '_org',
    subjectKind: 'service',
    subjectId: 'rest-api',
    credentialKind: 'internal',
    credentialId: operation,
    executingPluginId: 'rest-api',
    executionId: operationId,
    operationId,
    fundingClass: fundingClass ?? 'platform_system',
    settlementOwner: true,
  };
}

function parseProviderCostFemto(rawCost: unknown): bigint | undefined {
  if (typeof rawCost === 'string') {
    const trimmed = rawCost.trim();
    if (!trimmed) {
      return undefined;
    }
    try {
      return parseExactDecimalToFemtoUsd(trimmed, { maxFractionalDigits: 15, allowZero: true });
    } catch {
      return undefined;
    }
  }
  if (typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0) {
    try {
      return parseExactDecimalToFemtoUsd(rawCost.toFixed(15), {
        maxFractionalDigits: 15,
        allowZero: true,
      });
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export async function runGovernedLlmComplete(
  input: RunGovernedLlmCompleteInput,
): Promise<LLMResponse> {
  const llm = input.llm ?? platform.llm;
  if (!llm) {
    throw new Error('LLM adapter not available');
  }
  const now = input.now ?? Date.now;
  const engine = input.quotaEngine ?? getDefaultQuotaEngine(now);
  const installationId = input.installationId ?? process.env.KB_INSTALLATION_ID ?? 'default';

  if (!engine) {
    if (isSecuredRestMode() && input.fundingClass !== 'platform_system') {
      throw new ErrorEnvelopeError(
        createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
          message: 'Quota engine unavailable in secured mode; refusing ungoverned LLM call.',
        }),
      );
    }
    return llm.complete(input.prompt, input.options);
  }

  const billing = resolveBillingContext(
    input.headers,
    input.operation,
    input.fundingClass ?? (input.headers ? 'caller' : 'platform_system'),
    installationId,
  );
  const serialized = JSON.stringify({
    prompt: input.prompt,
    systemPrompt: input.options?.systemPrompt ?? '',
  });
  const inputTokenBound = Math.max(1, Buffer.byteLength(serialized, 'utf8'));
  const maxOutputTokens =
    typeof input.options?.maxTokens === 'number' &&
    Number.isFinite(input.options.maxTokens) &&
    input.options.maxTokens > 0
      ? Math.ceil(input.options.maxTokens)
      : 1000;
  const routerResolvedModel = (() => {
    const candidate = llm as Partial<ILLMRouter>;
    if (typeof candidate.resolve === 'function') {
      try {
        const res = candidate.resolve();
        if (typeof res?.model === 'string' && res.model.trim() && res.model !== 'default') {
          return res.model.trim();
        }
      } catch {
        // Ignore router resolution failure; fall back to adapter.model.
      }
    }
    return undefined;
  })();
  const platformMeta = getPlatformQuotaMetadata(platform as object);
  const model =
    typeof input.options?.model === 'string' && input.options.model.trim()
      ? input.options.model.trim()
      : typeof (llm as unknown as { model?: unknown }).model === 'string'
        ? (llm as unknown as { model: string }).model
        : (routerResolvedModel ?? platformMeta?.llmModel);
  const effectivePricingConfig =
    input.pricingConfig ?? platformMeta?.usagePricing;
  const rates = resolveLlmFemtoRates(model, effectivePricingConfig);
  const costHold = rates.isPriced
    ? computeHardInputCeilingFemto({
        model: model ?? 'unknown',
        rates: {
          uncachedInputFemtoPerToken: rates.uncachedInputFemtoPerToken,
          visibleOutputFemtoPerToken: rates.visibleOutputFemtoPerToken,
          ...(rates.cacheReadFemtoPerToken !== undefined
            ? { cacheReadFemtoPerToken: rates.cacheReadFemtoPerToken }
            : {}),
        },
        canonicalSerializedRequest: serialized,
        messageCount: 1,
        pinnedMaxTokens: maxOutputTokens,
      }).totalCeilingFemto
    : 0n;

  interface Held {
    reservationId: string;
    ownerEpoch: number;
    attemptEpoch: number;
    metric: 'llm.tokens' | 'ai.cost_nano_usd';
    dispatched: boolean;
    holdFemto: bigint;
    fallbackFemtoPerToken?: bigint;
  }

  const held: Held[] = [];
  const finalizeFailure = async (err: unknown, reason: string) => {
    const zeroLiability = isConfirmedZeroLiabilityError(err);
    for (const h of held) {
      if (!h.dispatched || zeroLiability) {
        await engine
          .releaseZeroLiability(h.reservationId, h.attemptEpoch, reason, now())
          .catch(() => {});
      } else {
        await engine
          .markPendingReconciliation(h.reservationId, h.attemptEpoch, reason, now())
          .catch(() => {});
      }
    }
  };

  try {
    const tokenCeiling = BigInt(inputTokenBound + maxOutputTokens);
    await engine.enforceMatchingPerCallLimits({
      billing,
      resource: 'llm',
      metric: 'llm.max_tokens_per_request',
      value: tokenCeiling,
      nowMs: now(),
    });
    await engine.enforceMatchingBurstLimits({
      billing,
      resource: 'llm',
      metric: 'llm.rpm',
      cost: 1,
      nowMs: now(),
    });

    const tokRes = await engine.admitAndReserve({
      billing,
      resource: 'llm',
      metric: 'llm.tokens',
      requestedHoldFemto: tokenCeiling,
      pricingRevision: 'rest-v1',
      model,
      nowMs: now(),
    });
    if (tokRes.reservation) {
      held.push({
        reservationId: tokRes.reservation.reservationId,
        ownerEpoch: tokRes.reservation.ownerEpoch,
        attemptEpoch: tokRes.reservation.activeAttemptEpoch,
        metric: 'llm.tokens',
        dispatched: false,
        holdFemto: BigInt(tokRes.reservation.requestedHoldFemto),
      });
    }

    const costRes = await engine.admitAndReserve({
      billing,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: costHold,
      pricingRevision: 'rest-v1',
      model,
      isPriced: rates.isPriced,
      ...(!rates.isPriced
        ? { fallbackHoldTokens: inputTokenBound + 64 * 2 + maxOutputTokens }
        : {}),
      nowMs: now(),
    });
    if (costRes.reservation) {
      held.push({
        reservationId: costRes.reservation.reservationId,
        ownerEpoch: costRes.reservation.ownerEpoch,
        attemptEpoch: costRes.reservation.activeAttemptEpoch,
        metric: 'ai.cost_nano_usd',
        dispatched: false,
        holdFemto: BigInt(costRes.reservation.requestedHoldFemto),
        ...(costRes.fallbackFemtoPerToken !== undefined
          ? { fallbackFemtoPerToken: costRes.fallbackFemtoPerToken }
          : {}),
      });
    }

    for (const h of held) {
      const dispatched = await engine.authorizeDispatchAttempt({
        reservationId: h.reservationId,
        expectedOwnerEpoch: h.ownerEpoch,
        expectedAttemptEpoch: h.attemptEpoch,
        nowMs: now(),
      });
      h.ownerEpoch = dispatched.ownerEpoch;
      h.attemptEpoch = dispatched.activeAttemptEpoch;
      h.dispatched = true;
    }

    // Always pin maxTokens and retry fence on upstream call (P1-C + P2-7).
    const pinnedOptions: LLMOptions & {
      requireZeroLiabilityForRetry?: boolean;
      beforeUpstreamAttempt?: (attempt: number) => Promise<void>;
    } = {
      ...(input.options ?? {}),
      maxTokens: maxOutputTokens,
      requireZeroLiabilityForRetry: true,
      beforeUpstreamAttempt: async (attempt: number) => {
        if (attempt > 1) {
          for (const h of held) {
            const updated = await engine.authorizeDispatchAttempt({
              reservationId: h.reservationId,
              expectedOwnerEpoch: h.ownerEpoch,
              expectedAttemptEpoch: h.attemptEpoch,
              isRetry: true,
              nowMs: now(),
            });
            h.ownerEpoch = updated.ownerEpoch;
            h.attemptEpoch = updated.activeAttemptEpoch;
            h.dispatched = true;
          }
        }
      },
    };

    const response = await llm.complete(input.prompt, pinnedOptions);
    const promptTokens = response.usage?.promptTokens ?? 0;
    const completionTokens = response.usage?.completionTokens ?? 0;
    const totalTokens = BigInt(Math.max(0, promptTokens + completionTokens));
    const explicitCost = parseProviderCostFemto(
      (response as { costUsd?: unknown }).costUsd,
    );
    const costEntry = held.find((h) => h.metric === 'ai.cost_nano_usd');
    const costFallbackRate = costEntry?.fallbackFemtoPerToken;
    const costFemto =
      explicitCost ??
      (rates.isPriced
        ? BigInt(Math.max(0, promptTokens)) * rates.uncachedInputFemtoPerToken +
          BigInt(Math.max(0, completionTokens)) * rates.visibleOutputFemtoPerToken
        : costFallbackRate !== undefined && costFallbackRate > 0n
          ? totalTokens > 0n
            ? totalTokens * costFallbackRate
            : (costEntry?.holdFemto ?? 0n)
          : 0n);

    for (const h of held) {
      const settledFemto = h.metric === 'ai.cost_nano_usd' ? costFemto : totalTokens;
      try {
        await engine.settleReservation({
          reservationId: h.reservationId,
          expectedState: 'dispatched',
          expectedOwnerEpoch: h.ownerEpoch,
          expectedAttemptEpoch: h.attemptEpoch,
          settledFemto,
          ...(!rates.isPriced && h.metric === 'ai.cost_nano_usd' && costFallbackRate
            ? { usageStatus: 'finalized_conservative_ceiling' as const }
            : {}),
          nowMs: now(),
        });
      } catch (settleErr) {
        await engine
          .markPendingReconciliation(
            h.reservationId,
            h.attemptEpoch,
            settleErr instanceof Error ? settleErr.message : 'post_call_settlement_failed',
            now(),
          )
          .catch(() => {});
      }
    }

    return response;
  } catch (err) {
    await finalizeFailure(err, `${input.operation}_failed`);
    throw err;
  }
}
