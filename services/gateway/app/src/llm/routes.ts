/**
 * @module AI Gateway — OpenAI-compatible LLM endpoint.
 *
 * Exposes `POST /api/v1/llm/chat/completions` using OpenAI ChatCompletion format.
 * Model field is a tier abstraction (small/medium/large) — never a literal model name.
 * All calls go through the platform LLM chain: QueuedLLM → AnalyticsLLM → LLMRouter → adapter.
 *
 * Quota enforcement follows ADR-0075 Rev 10 via `QuotaGovernanceEngine` (`tx1` admit ->
 * `tx_dispatch` authorize strictly before HTTP 200 SSE headers / upstream I/O -> settle/release).
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { sendAuthError } from '../auth/error-response.js';
import { platform } from '@kb-labs/core-runtime';
import {
  ErrorEnvelopeError,
  getCatalogEntry,
  isErrorCode,
  isQuotaExceededError,
  normalizeDisjointLlmUsage,
  totalTokensFromDisjoint,
  type ILLM,
  type ILLMRouter,
  type ILogger,
  type LLMMessage,
  type LLMTool,
  type LLMToolCallOptions,
  type LLMTier,
  type PricingCatalogService,
  type PricingDecision,
  type QuotaGovernanceEngine,
  type UsagePricingConfig,
} from '@kb-labs/core-platform';
import type {
  IPolicyDecisionPoint,
  PlatformAppsStore,
  UnifiedPolicyDecisionPoint,
} from '@kb-labs/gateway-auth';
import {
  ChatCompletionRequestSchema,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatCompletionChunk,
} from '@kb-labs/gateway-contracts';
import {
  admitAndDispatchGatewayReservations,
  authorizeRetryForReservations,
  buildGatewayBillingContext,
  computeGatewaySettledCostDetails,
  createGatewayQuotaEngine,
  estimateGatewayCostHold,
  estimateTextTokens,
  evaluatePlatformAppLlmModelGrant,
  finalizeFailedQuotaReservations,
  isPlatformAppRecordActive,
  markPendingReconciliationForReservations,
  resolveHeaderScopedAuthContext,
  settleActiveQuotaReservation,
  settleAllActiveQuotaReservations,
  type ActiveQuotaReservation,
  type GatewayCostEstimate,
} from './budget-guard.js';

export interface LLMGatewayRouteOptions {
  authEnabled?: boolean;
  quotaEngine?: QuotaGovernanceEngine;
  pricingCatalog?: PricingCatalogService;
  platformApps?: PlatformAppsStore;
  pdp?: IPolicyDecisionPoint | UnifiedPolicyDecisionPoint;
  installationId?: string;
  pricingConfig?: UsagePricingConfig;
  configuredAdapterPackage?: string;
  configuredModel?: string;
  now?: () => number;
}

// ── Tier resolution ───────────────────────────────────────────────────────

interface ResolvedLLMTarget {
  adapter: ILLM;
  providerKey: string;
  primaryModel?: string;
  candidateModels: string[];
}

function normalizeGatewayProviderKey(raw: string | undefined): string {
  if (!raw || !raw.trim()) {
    return '*';
  }
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^@[^/]+\/adapters-/, '')
    .replace(/^adapters-/, '');
  return cleaned || '*';
}

function isLLMRouter(llm: ILLM): llm is ILLM & ILLMRouter {
  return typeof (llm as Partial<ILLMRouter>).resolveAdapter === 'function';
}

function readOptionalFallbackModels(binding: unknown): string[] {
  if (!binding || typeof binding !== 'object') {
    return [];
  }
  const obj = binding as Record<string, unknown>;
  const out: string[] = [];
  if (typeof obj.fallbackModel === 'string') {
    out.push(obj.fallbackModel);
  }
  if (Array.isArray(obj.fallbackModels)) {
    for (const m of obj.fallbackModels) {
      if (typeof m === 'string') {
        out.push(m);
      }
    }
  }
  return out;
}

function extractAdapterModel(adapter: unknown): string | undefined {
  if (!adapter || typeof adapter !== 'object') {
    return undefined;
  }
  const obj = adapter as { model?: unknown; getModel?: () => unknown };
  if (typeof obj.model === 'string' && obj.model.trim() && obj.model.trim() !== 'default') {
    return obj.model.trim();
  }
  if (typeof obj.getModel === 'function') {
    const val = obj.getModel();
    if (typeof val === 'string' && val.trim() && val.trim() !== 'default') {
      return val.trim();
    }
  }
  return undefined;
}

function extractAdapterProvider(adapter: unknown): string | undefined {
  if (!adapter || typeof adapter !== 'object') {
    return undefined;
  }
  const obj = adapter as { provider?: unknown; adapterId?: unknown };
  if (typeof obj.provider === 'string' && obj.provider.trim() && obj.provider.trim() !== 'default') {
    return obj.provider.trim();
  }
  if (typeof obj.adapterId === 'string' && obj.adapterId.trim() && obj.adapterId.trim() !== 'default') {
    return obj.adapterId.trim();
  }
  return undefined;
}

/**
 * Resolve tier to a concrete ILLM adapter via LLMRouter.
 * If no router (single-adapter setup), returns platform.llm directly.
 */
async function resolveLLMForTier(
  tier: LLMTier,
  fallback?: { configuredAdapterPackage?: string; configuredModel?: string },
): Promise<ResolvedLLMTarget | undefined> {
  const llm = platform.llm;
  if (!llm) {
    return undefined;
  }

  if (isLLMRouter(llm)) {
    const binding = await llm.resolveAdapter({ tier });
    const bindingObj = binding as unknown as Record<string, unknown>;
    const rawBindingModel =
      typeof binding.model === 'string' && binding.model.trim() && binding.model.trim() !== 'default'
        ? binding.model.trim()
        : undefined;
    const primaryModel =
      rawBindingModel ?? extractAdapterModel(binding.adapter) ?? fallback?.configuredModel;
    const candidateModels: string[] = [];
    if (primaryModel) {
      candidateModels.push(primaryModel);
    }
    candidateModels.push(...readOptionalFallbackModels(binding));
    const rawBindingProvider =
      typeof bindingObj.provider === 'string' && bindingObj.provider.trim() && bindingObj.provider.trim() !== 'default'
        ? bindingObj.provider.trim()
        : typeof bindingObj.adapterId === 'string' && bindingObj.adapterId.trim() && bindingObj.adapterId.trim() !== 'default'
          ? bindingObj.adapterId.trim()
          : undefined;
    const rawProvider =
      rawBindingProvider ?? extractAdapterProvider(binding.adapter) ?? fallback?.configuredAdapterPackage;
    return {
      adapter: binding.adapter,
      providerKey: normalizeGatewayProviderKey(rawProvider),
      primaryModel,
      candidateModels,
    };
  }

  const singleModel = extractAdapterModel(llm) ?? fallback?.configuredModel;
  const rawProvider = extractAdapterProvider(llm) ?? fallback?.configuredAdapterPackage;
  return {
    adapter: llm,
    providerKey: normalizeGatewayProviderKey(rawProvider),
    primaryModel: singleModel,
    candidateModels: singleModel ? [singleModel] : [],
  };
}

function sendQuotaErrorResponse(reply: FastifyReply, err: unknown): FastifyReply | null {
  if (isQuotaExceededError(err)) {
    const envelope = err instanceof ErrorEnvelopeError ? err.envelope : err;
    const isBurst = envelope.code !== 'KB_QUOTA_EXCEEDED';
    return reply.code(429).send({
      error: {
        message: envelope.message,
        type: isBurst ? 'rate_limit_error' : 'insufficient_quota',
        code: envelope.code,
        param: null,
      },
      kbErrorEnvelope: envelope,
    });
  }
  if (err instanceof ErrorEnvelopeError) {
    const envelope = err.envelope;
    const status = isErrorCode(envelope.code) ? (getCatalogEntry(envelope.code).httpStatus ?? 500) : 500;
    if (envelope.code === 'KB_RUNTIME_RATE_LIMITED') {
      return reply.code(429).send({
        error: {
          message: envelope.message,
          type: 'rate_limit_error',
          code: 'KB_RUNTIME_RATE_LIMITED',
          param: null,
        },
        kbErrorEnvelope: envelope,
      });
    }
    if (envelope.code.startsWith('KB_QUOTA_')) {
      return reply.code(status).send({
        error: {
          message: envelope.message,
          type: 'insufficient_quota',
          code: envelope.code,
          param: null,
        },
        kbErrorEnvelope: envelope,
      });
    }
    if (status === 401 || status === 403) {
      return reply.code(status).send({
        error: {
          message: envelope.message,
          type: status === 401 ? 'authentication_error' : 'permission_error',
          code: envelope.code,
          param: null,
        },
        kbErrorEnvelope: envelope,
      });
    }
  }
  return null;
}

function serializePromptRequest(req: ChatCompletionRequest): string {
  return JSON.stringify({
    messages: req.messages,
    tools: req.tools ?? [],
  });
}

// ── Route registration ────────────────────────────────────────────────────

/**
 * Register AI Gateway routes on the given Fastify scope.
 * The scope is expected to have the auth middleware already applied.
 */
export function registerLLMGatewayRoutes(
  app: FastifyInstance,
  logger: ILogger,
  options?: LLMGatewayRouteOptions,
): void {
  const securedMode = options?.authEnabled !== false;
  const now = options?.now ?? Date.now;
  const quotaEngine = options?.quotaEngine ?? createGatewayQuotaEngine({ logger, now });

  // hide: true — can stream SSE (text/event-stream), incompatible with OpenAPI response schema
  app.post(
    '/api/v1/llm/chat/completions',
    {
      config: { ux: 'raw', authScope: 'project' },
      schema: {
        tags: ['LLM'],
        summary: 'OpenAI-compatible chat completions',
        hide: true,
      },
    },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (auth.source === 'api-token') {
        return reply.code(403).send({
          error: {
            message:
              'Personal API tokens are not authorized for direct AI Gateway LLM completions.',
            type: 'permission_error',
            code: 'KB_AUTH_FORBIDDEN',
            param: null,
          },
        });
      }

      const parsed = ChatCompletionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            message: 'Bad Request',
            type: 'invalid_request_error',
            code: null,
            param: null,
          },
          issues: parsed.error.issues,
        });
      }

      const req = parsed.data;
      const requestId = `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      // Verify active PlatformApp credential before resolving/reserving
      const isPlatformApp = auth.source === 'platform-app';
      const appId = auth.appId ?? auth.userId;
      let appRecord: Awaited<ReturnType<PlatformAppsStore['findActiveById']>> = null;
      if (isPlatformApp) {
        const fresh = await options?.platformApps?.findActiveById(appId, auth.namespaceId);
        if (!isPlatformAppRecordActive(fresh, now())) {
          return reply.code(401).send({
            error: {
              message: 'Platform app credential is invalid, revoked, or expired.',
              type: 'authentication_error',
              code: 'KB_AUTH_REQUIRED',
              param: null,
            },
          });
        }
        appRecord = fresh;
      }

      const scopedAuth = await resolveHeaderScopedAuthContext({
        auth,
        headers: request.headers as Record<string, string | string[] | undefined>,
        securedMode,
        pdp: options?.pdp,
        appRecord,
      });
      if (!scopedAuth.ok) {
        return reply.code(scopedAuth.status).send({
          error: {
            message: scopedAuth.message,
            type: scopedAuth.status === 400 ? 'invalid_request_error' : 'permission_error',
            code: scopedAuth.code,
            param: null,
          },
        });
      }
      const effectiveAuth = scopedAuth.auth;

      // Resolve tier to LLM adapter (and concrete model names for grant check)
      const resolvedTarget = await resolveLLMForTier(req.model, {
        configuredAdapterPackage: options?.configuredAdapterPackage,
        configuredModel: options?.configuredModel,
      });
      if (!resolvedTarget) {
        return reply.code(503).send({
          error: {
            message: `LLM not available for tier "${req.model}"`,
            type: 'server_error',
            code: null,
            param: null,
          },
        });
      }

      // Enforce platform.llm model grants fail-closed for PlatformApp callers
      if (isPlatformApp && appRecord) {
        const grant = evaluatePlatformAppLlmModelGrant(
          appRecord.manifestPermissions,
          resolvedTarget.candidateModels,
        );
        if (!grant.allowed) {
          return reply.code(403).send({
            error: {
              message: grant.reason,
              type: 'permission_error',
              code: 'KB_AUTH_FORBIDDEN',
              param: null,
            },
          });
        }
      }

      const serializedRequest = serializePromptRequest(req);
      const requestedMaxTokens = Math.max(0, Math.ceil(req.max_tokens ?? 2048));
      const resolvedModel = resolvedTarget.primaryModel ?? req.model;
      const estimatedInputTokens = estimateTextTokens(serializedRequest);
      const estimatedTotalTokens = estimatedInputTokens + requestedMaxTokens;

      // tx1 (admitAndReserve) -> tx_dispatch (authorizeDispatchAttempt) strictly
      // before sending HTTP 200 SSE streaming headers or calling upstream LLM.
      // Enforces both `llm.tokens` and `ai.cost_nano_usd` (with `isPriced` / `fallbackHoldTokens`).
      let activeReservations: ActiveQuotaReservation[] = [];
      let settlementPricing: SettlementPricingMap | undefined;
      let costEstimate: GatewayCostEstimate = {
        isPriced: false,
        holdFemto: 0n,
        fallbackHoldTokens: estimatedTotalTokens,
        inputTokenBound: estimatedInputTokens,
      };
      if (quotaEngine) {
        const billing = buildGatewayBillingContext(effectiveAuth, {
          installationId: options?.installationId,
          mode: securedMode ? 'secured' : 'local',
          operationId: requestId,
          appRecord: appRecord ?? undefined,
        });

        try {
          await quotaEngine.enforceMatchingPerCallLimits({
            billing,
            resource: 'llm',
            metric: 'llm.max_tokens_per_request',
            value: BigInt(estimatedTotalTokens),
            actorScopeType: isPlatformApp ? 'app' : undefined,
            nowMs: now(),
          });
          await quotaEngine.enforceMatchingBurstLimits({
            billing,
            resource: 'llm',
            metric: 'llm.rpm',
            cost: 1,
            actorScopeType: isPlatformApp ? 'app' : undefined,
            nowMs: now(),
          });

          // Resolve authoritative PricingDecision across all candidate routing
          // targets (ADR-0075 Rev 11, P0.2) and hold the conservative max so a
          // free primary model never authorizes an unreserved paid fallback.
          const candidateModels =
            resolvedTarget.candidateModels.length > 0
              ? resolvedTarget.candidateModels
              : [resolvedModel];
          let resolvedDecision: PricingDecision | undefined;
          let decisionsByModel = new Map<string, PricingDecision>();
          let primaryDecision: PricingDecision | undefined;
          const resolveTierPricing = async (forceRefresh: boolean) => {
            const nextMap = new Map<string, PricingDecision>();
            let nextMaxEstimate: GatewayCostEstimate | undefined;
            let nextHoldDecision: PricingDecision | undefined;
            let unpricedUnknownCandidate: { est: GatewayCostEstimate; decision: PricingDecision } | undefined;
            if (options?.pricingCatalog) {
              for (const cand of candidateModels) {
                const decision = await options.pricingCatalog.resolve({
                  resource: 'llm',
                  providerKey: resolvedTarget.providerKey,
                  model: cand,
                  ...(forceRefresh ? { forceRefresh: true } : {}),
                });
                nextMap.set(cand, decision);
                const est = estimateGatewayCostHold({
                  resource: 'llm',
                  model: cand,
                  serializedRequest,
                  messageCount: req.messages.length,
                  toolCount: req.tools?.length ?? 0,
                  maxOutputTokens: requestedMaxTokens,
                  pricingDecision: decision,
                  pricingConfig: options?.pricingConfig,
                });
                if (!est.isPriced && decision.source === 'unknown') {
                  unpricedUnknownCandidate ??= { est, decision };
                } else if (!nextMaxEstimate || est.holdFemto > nextMaxEstimate.holdFemto) {
                  nextMaxEstimate = est;
                  nextHoldDecision = decision;
                }
              }
            }
            // Any unknown candidate makes the reservation unpriced regardless of candidate order.
            if (unpricedUnknownCandidate) {
              nextMaxEstimate = unpricedUnknownCandidate.est;
              nextHoldDecision = unpricedUnknownCandidate.decision;
            }
            const nextPrimary = nextMap.get(resolvedModel);
            const nextCostEstimate =
              nextMaxEstimate ??
              estimateGatewayCostHold({
                resource: 'llm',
                model: resolvedModel,
                serializedRequest,
                messageCount: req.messages.length,
                toolCount: req.tools?.length ?? 0,
                maxOutputTokens: requestedMaxTokens,
                pricingDecision: nextHoldDecision,
                pricingConfig: options?.pricingConfig,
              });
            return {
              decisionsByModel: nextMap,
              primaryDecision: nextPrimary,
              holdDecision: nextHoldDecision,
              costEstimate: nextCostEstimate,
            };
          };
          const initialTierPricing = await resolveTierPricing(false);
          decisionsByModel = initialTierPricing.decisionsByModel;
          primaryDecision = initialTierPricing.primaryDecision;
          resolvedDecision = initialTierPricing.holdDecision;
          costEstimate = initialTierPricing.costEstimate;

          const admitSpecs = (decision?: PricingDecision) => [
            {
              resource: 'llm' as const,
              metric: 'llm.tokens' as const,
              requestedHoldFemto: BigInt(estimatedTotalTokens),
              pricingRevision: decision?.catalogRevision ?? 'gateway-v1',
              model: resolvedModel,
              actorScopeType: isPlatformApp ? ('app' as const) : undefined,
            },
            {
              resource: 'llm' as const,
              metric: 'ai.cost_nano_usd' as const,
              requestedHoldFemto: costEstimate.holdFemto,
              pricingRevision: decision?.catalogRevision ?? 'gateway-v1',
              ...(decision ? { pricingDecision: decision } : {}),
              model: resolvedModel,
              provider: resolvedTarget.providerKey,
              isPriced: costEstimate.isPriced,
              ...(costEstimate.fallbackHoldTokens !== undefined
                ? { fallbackHoldTokens: costEstimate.fallbackHoldTokens }
                : {}),
              actorScopeType: isPlatformApp ? ('app' as const) : undefined,
            },
          ];

          const verifyCred = isPlatformApp
            ? async () => {
                const live = await options?.platformApps?.findActiveById(
                  appRecord!.appId,
                  appRecord!.tenantId,
                );
                return live && isPlatformAppRecordActive(live, now())
                  ? { ok: true as const }
                  : { ok: false as const, status: 401 as const, reason: 'Platform app revoked or expired' };
              }
            : undefined;

          let admitAttempts = 0;
          while (true) {
            try {
              activeReservations = await admitAndDispatchGatewayReservations({
                engine: quotaEngine,
                billing,
                specs: admitSpecs(resolvedDecision),
                now,
                verifyActiveCredential: verifyCred,
              });
              break;
            } catch (admitErr) {
              const isRevConflict =
                admitErr instanceof ErrorEnvelopeError &&
                admitErr.envelope.code === 'KB_QUOTA_PRICING_REVISION_CONFLICT';
              if (isRevConflict && options?.pricingCatalog && admitAttempts < 2) {
                admitAttempts++;
                const refreshed = await resolveTierPricing(true);
                decisionsByModel = refreshed.decisionsByModel;
                primaryDecision = refreshed.primaryDecision;
                resolvedDecision = refreshed.holdDecision;
                costEstimate = refreshed.costEstimate;
                continue;
              }
              throw admitErr;
            }
          }
          const costFallback = activeReservations.find(
            (r) => r.metric === 'ai.cost_nano_usd' && r.fallbackFemtoPerToken !== undefined,
          )?.fallbackFemtoPerToken;
          if (costFallback !== undefined) {
            costEstimate.fallbackFemtoPerToken = costFallback;
          }
          settlementPricing = {
            decisionsByModel,
            primaryDecision,
            pricingCatalog: options?.pricingCatalog,
            providerKey: resolvedTarget.providerKey,
          };
        } catch (err) {
          const handled = sendQuotaErrorResponse(reply, err);
          if (handled) {
            return handled;
          }
          throw err;
        }
      } else if (isPlatformApp) {
        const live = await options?.platformApps?.findActiveById(appId, auth.namespaceId);
        if (!isPlatformAppRecordActive(live, now())) {
          return reply.code(401).send({
            error: {
              message: 'Platform app credential is invalid, revoked, or expired.',
              type: 'authentication_error',
              code: 'KB_AUTH_REQUIRED',
              param: null,
            },
          });
        }
      }

      logger.info('AI Gateway request', {
        requestId,
        tier: req.model,
        stream: req.stream,
        messageCount: req.messages.length,
        hasTools: !!req.tools?.length,
        tenantId: auth.namespaceId,
      });

      const beforeUpstreamAttempt =
        activeReservations.length > 0
          ? async (attempt: number) => {
              if (attempt > 1) {
                await authorizeRetryForReservations(activeReservations, now());
              }
            }
          : undefined;

      try {
        if (req.stream) {
          return await handleStreamingRequest(
            reply,
            resolvedTarget.adapter,
            req,
            requestId,
            logger,
            estimatedInputTokens,
            requestedMaxTokens,
            activeReservations,
            costEstimate,
            settlementPricing,
            beforeUpstreamAttempt,
            now,
          );
        }
        return await handleCompletionRequest(
          reply,
          resolvedTarget.adapter,
          req,
          requestId,
          estimatedInputTokens,
          requestedMaxTokens,
          activeReservations,
          costEstimate,
          settlementPricing,
          beforeUpstreamAttempt,
          now,
        );
      } catch (err) {
        await finalizeFailedQuotaReservations(
          activeReservations,
          err,
          'upstream_llm_error',
          now(),
          { headersSent: reply.raw.headersSent },
        );
        const quotaHandled = sendQuotaErrorResponse(reply, err);
        if (quotaHandled) {
          return quotaHandled;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        logger.error('AI Gateway error', error, { requestId, tier: req.model });
        return reply.code(500).send({
          error: {
            message: 'Internal server error',
            type: 'server_error',
            code: null,
            param: null,
          },
        });
      }
    },
  );
}

// ── Non-streaming handler ─────────────────────────────────────────────────

interface SettlementPricingMap {
  decisionsByModel: Map<string, PricingDecision>;
  primaryDecision?: PricingDecision;
  pricingCatalog?: PricingCatalogService;
  providerKey: string;
}

async function resolveEstimateForExecutedModel(
  costEstimate: GatewayCostEstimate,
  settlementPricing: SettlementPricingMap | undefined,
  executedModel: string | undefined,
): Promise<GatewayCostEstimate> {
  if (!settlementPricing) {
    return costEstimate;
  }
  const trimmed = executedModel?.trim();
  if (!trimmed) {
    const fallback = settlementPricing.primaryDecision ?? costEstimate.pricingDecision;
    return fallback && fallback !== costEstimate.pricingDecision
      ? { ...costEstimate, pricingDecision: fallback }
      : costEstimate;
  }
  const cached = settlementPricing.decisionsByModel.get(trimmed);
  if (cached) {
    return cached !== costEstimate.pricingDecision
      ? { ...costEstimate, pricingDecision: cached }
      : costEstimate;
  }
  // Exact-match miss (e.g. upstream dated ID vs alias): resolve directly in catalog;
  // on unpriced/miss, fall back to the conservative max hold decision (NEVER primaryDecision).
  if (settlementPricing.pricingCatalog) {
    const lookedUp = await settlementPricing.pricingCatalog.resolve({
      resource: 'llm',
      providerKey: settlementPricing.providerKey,
      model: trimmed,
    });
    if (lookedUp.isPriced) {
      return { ...costEstimate, pricingDecision: lookedUp };
    }
  }
  return costEstimate;
}

async function handleCompletionRequest(
  reply: FastifyReply,
  llm: ILLM,
  req: ChatCompletionRequest,
  requestId: string,
  estimatedInputTokens: number,
  pinnedMaxTokens: number,
  activeReservations: ActiveQuotaReservation[],
  costEstimate: GatewayCostEstimate,
  settlementPricing: SettlementPricingMap | undefined,
  beforeUpstreamAttempt: ((attempt: number) => Promise<void>) | undefined,
  now: () => number,
) {
  const messages = toILLMMessages(req);
  const startTime = Date.now();
  const hasTools = req.tools && req.tools.length > 0;
  const retryGuardOptions = {
    requireZeroLiabilityForRetry: true,
    ...(beforeUpstreamAttempt ? { beforeUpstreamAttempt } : {}),
  };

  if (hasTools && llm.chatWithTools) {
    const tools = toILLMTools(req.tools!);
    const options: LLMToolCallOptions & {
      requireZeroLiabilityForRetry?: boolean;
      beforeUpstreamAttempt?: (attempt: number) => Promise<void>;
    } = {
      temperature: req.temperature,
      maxTokens: pinnedMaxTokens,
      stop: normalizeStop(req.stop),
      tools,
      toolChoice: req.tool_choice as LLMToolCallOptions['toolChoice'],
      ...retryGuardOptions,
    };

    const result = await llm.chatWithTools(messages, options);
    const disjoint = normalizeDisjointLlmUsage({
      ...result.usage,
      providerUsage: result.usage.providerUsage as Record<string, unknown> | undefined,
    });
    const totalTokens = totalTokensFromDisjoint(disjoint);
    const settlementDetails = computeGatewaySettledCostDetails({
      resource: 'llm',
      response: result,
      estimate: await resolveEstimateForExecutedModel(costEstimate, settlementPricing, result.model),
      fallbackInputTokens: estimatedInputTokens,
      fallbackOutputTokens: result.usage.completionTokens,
    });
    await settleAllActiveQuotaReservations(
      activeReservations,
      (entry) => (entry.metric === 'ai.cost_nano_usd' ? settlementDetails.settledFemto : totalTokens),
      now(),
      undefined,
      (entry) => {
        if (entry.metric !== 'ai.cost_nano_usd') {
          return undefined;
        }
        return {
          ...(settlementDetails.effectiveSource === 'fallback_max'
            ? { usageStatus: 'finalized_conservative_ceiling' as const }
            : {}),
          ...(settlementDetails.reportedProviderCostFemto !== undefined
            ? { reportedProviderCostFemto: settlementDetails.reportedProviderCostFemto }
            : {}),
        };
      },
    );

    const toolCalls = result.toolCalls?.map((tc) => ({
      id: tc.id,
      type: 'function' as const,
      function: {
        name: tc.name,
        arguments: typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input),
      },
    }));

    const finishReason =
      result.stopReason === 'tool_use'
        ? ('tool_calls' as const)
        : result.stopReason === 'max_tokens'
          ? ('length' as const)
          : ('stop' as const);

    const response: ChatCompletionResponse = {
      id: requestId,
      object: 'chat.completion',
      created: Math.floor(startTime / 1000),
      model: req.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: result.content || null,
            ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finishReason,
        },
      ],
      usage: {
        prompt_tokens: result.usage.promptTokens,
        completion_tokens: result.usage.completionTokens,
        total_tokens: result.usage.promptTokens + result.usage.completionTokens,
      },
    };

    return reply.code(200).send(response);
  }

  // No tools — use simple complete()
  const systemPrompt = messages.find((m) => m.role === 'system')?.content;
  const userMessages = messages.filter((m) => m.role !== 'system');
  const prompt = userMessages.map((m) => m.content).join('\n\n');

  const completeOptions: Parameters<ILLM['complete']>[1] & {
    requireZeroLiabilityForRetry?: boolean;
    beforeUpstreamAttempt?: (attempt: number) => Promise<void>;
  } = {
    systemPrompt,
    temperature: req.temperature,
    maxTokens: pinnedMaxTokens,
    stop: normalizeStop(req.stop),
    ...retryGuardOptions,
  };
  const result = await llm.complete(prompt, completeOptions);
  const disjoint = normalizeDisjointLlmUsage({
    ...result.usage,
    providerUsage: result.usage.providerUsage as Record<string, unknown> | undefined,
  });
  const totalTokens = totalTokensFromDisjoint(disjoint);
  const settlementDetails = computeGatewaySettledCostDetails({
    resource: 'llm',
    response: result,
    estimate: await resolveEstimateForExecutedModel(costEstimate, settlementPricing, result.model),
    fallbackInputTokens: estimatedInputTokens,
    fallbackOutputTokens: result.usage.completionTokens,
  });
  await settleAllActiveQuotaReservations(
    activeReservations,
    (entry) => (entry.metric === 'ai.cost_nano_usd' ? settlementDetails.settledFemto : totalTokens),
    now(),
    undefined,
    (entry) => {
      if (entry.metric !== 'ai.cost_nano_usd') {
        return undefined;
      }
      return {
        ...(settlementDetails.effectiveSource === 'fallback_max'
          ? { usageStatus: 'finalized_conservative_ceiling' as const }
          : {}),
        ...(settlementDetails.reportedProviderCostFemto !== undefined
          ? { reportedProviderCostFemto: settlementDetails.reportedProviderCostFemto }
          : {}),
      };
    },
  );

  const response: ChatCompletionResponse = {
    id: requestId,
    object: 'chat.completion',
    created: Math.floor(startTime / 1000),
    model: req.model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: result.content },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.promptTokens + result.usage.completionTokens,
    },
  };

  return reply.code(200).send(response);
}

// ── Streaming handler ─────────────────────────────────────────────────────

async function handleStreamingRequest(
  reply: FastifyReply,
  llm: ILLM,
  req: ChatCompletionRequest,
  requestId: string,
  logger: ILogger,
  estimatedInputTokens: number,
  pinnedMaxTokens: number,
  activeReservations: ActiveQuotaReservation[],
  costEstimate: GatewayCostEstimate,
  settlementPricing: SettlementPricingMap | undefined,
  beforeUpstreamAttempt: ((attempt: number) => Promise<void>) | undefined,
  now: () => number,
) {
  const created = Math.floor(Date.now() / 1000);

  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Request-Id': requestId,
  });
  reply.raw.flushHeaders();

  const writeChunk = (chunk: ChatCompletionChunk): void => {
    if (!reply.raw.writableEnded) {
      reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
  };

  const writeDone = (): void => {
    if (!reply.raw.writableEnded) {
      reply.raw.write('data: [DONE]\n\n');
      reply.raw.end();
    }
  };

  const systemPrompt = req.messages.find((m) => m.role === 'system')?.content;
  const userMessages = req.messages.filter((m) => m.role !== 'system');
  const prompt = userMessages.map((m) => m.content).join('\n\n');
  let streamedBytes = 0;
  let finalized = false;
  let capturedStreamUsage:
    | {
        promptTokens?: number;
        completionTokens?: number;
        billablePromptTokens?: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        cacheWrite5mTokens?: number;
        cacheWrite1hTokens?: number;
        reasoningTokens?: number;
        promptIncludesCacheRead?: boolean;
        completionIncludesReasoning?: boolean;
        providerUsage?: Record<string, unknown>;
        costUsd?: number | string;
        model?: string;
      }
    | undefined;

  const onUsage = (usage: typeof capturedStreamUsage) => {
    if (usage && typeof usage === 'object') {
      capturedStreamUsage = usage;
    }
  };

  const streamOptions: Parameters<ILLM['stream']>[1] & {
    requireZeroLiabilityForRetry?: boolean;
    beforeUpstreamAttempt?: (attempt: number) => Promise<void>;
    onUsage?: (usage: typeof capturedStreamUsage) => void;
    metadata?: Record<string, unknown>;
  } = {
    systemPrompt,
    temperature: req.temperature,
    maxTokens: pinnedMaxTokens,
    stop: normalizeStop(req.stop),
    requireZeroLiabilityForRetry: true,
    onUsage,
    metadata: { onUsage },
    ...(beforeUpstreamAttempt ? { beforeUpstreamAttempt } : {}),
  };

  const onClose = () => {
    if (!finalized && !reply.raw.writableEnded) {
      finalized = true;
      void finalizeFailedQuotaReservations(
        activeReservations,
        new Error('client_aborted_stream'),
        'client_aborted_stream',
        now(),
        { headersSent: true, streamedBytes },
      );
    }
  };
  reply.raw.once('close', onClose);

  try {
    // Initial role chunk
    writeChunk({
      id: requestId,
      object: 'chat.completion.chunk',
      created,
      model: req.model,
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
    });

    // Stream text from LLM
    for await (const text of llm.stream(prompt, streamOptions)) {
      streamedBytes += Buffer.byteLength(text, 'utf8');
      writeChunk({
        id: requestId,
        object: 'chat.completion.chunk',
        created,
        model: req.model,
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      });
    }

    // Finish chunk
    writeChunk({
      id: requestId,
      object: 'chat.completion.chunk',
      created,
      model: capturedStreamUsage?.model ?? req.model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });

    // ADR-0075 Rev 11 (P0.6): NEVER settle UTF-8 byte counts or partial message_start usage as verified.
    // Settle `verified` strictly from verified terminal `onUsage`; otherwise mark pending_reconciliation.
    if (!finalized) {
      finalized = true;
      const hasTerminalCompletionCount =
        capturedStreamUsage !== undefined &&
        typeof capturedStreamUsage.completionTokens === 'number' &&
        Number.isFinite(capturedStreamUsage.completionTokens) &&
        capturedStreamUsage.completionTokens >= 0 &&
        (streamedBytes === 0 || capturedStreamUsage.completionTokens > 0);
      if (capturedStreamUsage && hasTerminalCompletionCount) {
        const disjoint = normalizeDisjointLlmUsage({
          promptTokens: capturedStreamUsage.promptTokens,
          completionTokens: capturedStreamUsage.completionTokens,
          billablePromptTokens: capturedStreamUsage.billablePromptTokens,
          cacheReadTokens: capturedStreamUsage.cacheReadTokens,
          cacheWriteTokens: capturedStreamUsage.cacheWriteTokens,
          cacheWrite5mTokens: capturedStreamUsage.cacheWrite5mTokens,
          cacheWrite1hTokens: capturedStreamUsage.cacheWrite1hTokens,
          reasoningTokens: capturedStreamUsage.reasoningTokens,
          promptIncludesCacheRead: capturedStreamUsage.promptIncludesCacheRead,
          completionIncludesReasoning: capturedStreamUsage.completionIncludesReasoning,
          providerUsage: capturedStreamUsage.providerUsage,
        });
        const promptTokens =
          disjoint.uncachedInputTokens +
          disjoint.cachedReadTokens +
          disjoint.cacheWrite5mTokens +
          disjoint.cacheWrite1hTokens;
        const completionTokens = disjoint.visibleOutputTokens + disjoint.reasoningOutputTokens;
        const totalTokens = totalTokensFromDisjoint(disjoint);
        const settlementDetails = computeGatewaySettledCostDetails({
          resource: 'llm',
          response: {
            model: capturedStreamUsage.model ?? req.model,
            costUsd: capturedStreamUsage.costUsd,
            usage: capturedStreamUsage,
          },
          estimate: await resolveEstimateForExecutedModel(
            costEstimate,
            settlementPricing,
            capturedStreamUsage.model,
          ),
          fallbackInputTokens: promptTokens,
          fallbackOutputTokens: completionTokens,
        });
        for (const entry of activeReservations) {
          try {
            const entryUsageStatus =
              entry.metric === 'ai.cost_nano_usd' && settlementDetails.effectiveSource === 'fallback_max'
                ? ('finalized_conservative_ceiling' as const)
                : ('verified' as const);
            await settleActiveQuotaReservation(
              entry,
              entry.metric === 'ai.cost_nano_usd' ? settlementDetails.settledFemto : totalTokens,
              now(),
              {
                usageStatus: entryUsageStatus,
                ...(entry.metric === 'ai.cost_nano_usd' &&
                settlementDetails.reportedProviderCostFemto !== undefined
                  ? { reportedProviderCostFemto: settlementDetails.reportedProviderCostFemto }
                  : {}),
                usage: {
                  model: capturedStreamUsage.model ?? req.model,
                  inputTokens: disjoint.uncachedInputTokens,
                  cachedReadTokens: disjoint.cachedReadTokens,
                  cacheWrite5mTokens: disjoint.cacheWrite5mTokens,
                  cacheWrite1hTokens: disjoint.cacheWrite1hTokens,
                  outputTokens: disjoint.visibleOutputTokens,
                  reasoningOutputTokens: disjoint.reasoningOutputTokens,
                  usageStatus: entryUsageStatus,
                },
              },
            );
          } catch (settleErr) {
            const reason = settleErr instanceof Error ? settleErr.message : 'stream_settlement_failed';
            logger.warn('Stream quota settlement failed; marking pending reconciliation', {
              requestId,
              reservationId: entry.reservation.reservationId,
              metric: entry.metric,
              error: reason,
            });
            await entry.engine
              .markPendingReconciliation(
                entry.reservation.reservationId,
                entry.reservation.activeAttemptEpoch,
                reason,
                now(),
              )
              .catch(() => {});
          }
        }
        const includeUsage = Boolean(req.stream_options?.include_usage);
        if (includeUsage) {
          writeChunk({
            id: requestId,
            object: 'chat.completion.chunk',
            created,
            model: capturedStreamUsage.model ?? req.model,
            choices: [],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          } as unknown as ChatCompletionChunk);
        }
      } else {
        await markPendingReconciliationForReservations(
          activeReservations,
          capturedStreamUsage
            ? 'stream_completed_without_terminal_output_usage'
            : 'stream_completed_without_terminal_usage',
          now(),
        );
      }
    }

    writeDone();
  } catch (err) {
    if (!finalized) {
      finalized = true;
      await finalizeFailedQuotaReservations(
        activeReservations,
        err,
        'upstream_stream_error',
        now(),
        { headersSent: reply.raw.headersSent, streamedBytes },
      );
    }
    const error = err instanceof Error ? err : new Error(String(err));
    logger.error('AI Gateway stream error', error, { requestId });
    if (!reply.raw.writableEnded) {
      reply.raw.write(
        `data: ${JSON.stringify({ error: { message: 'Upstream LLM stream error', type: 'server_error' } })}\n\n`,
      );
      reply.raw.end();
    }
  } finally {
    reply.raw.removeListener('close', onClose);
  }

  return reply;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function toILLMMessages(req: ChatCompletionRequest): LLMMessage[] {
  return req.messages.map((m) => {
    const msg: LLMMessage = { role: m.role, content: m.content };
    if (m.tool_call_id) {
      msg.toolCallId = m.tool_call_id;
    }
    if (m.tool_calls) {
      msg.toolCalls = m.tool_calls.map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        input: safeJsonParse(tc.function.arguments),
      }));
    }
    return msg;
  });
}

function toILLMTools(tools: NonNullable<ChatCompletionRequest['tools']>): LLMTool[] {
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description ?? '',
    inputSchema: t.function.parameters ?? {},
  }));
}

function normalizeStop(stop: string | string[] | undefined): string[] | undefined {
  if (!stop) {
    return undefined;
  }
  return Array.isArray(stop) ? stop : [stop];
}

function safeJsonParse(str: string): unknown {
  try {
    return JSON.parse(str);
  } catch {
    return str;
  }
}
