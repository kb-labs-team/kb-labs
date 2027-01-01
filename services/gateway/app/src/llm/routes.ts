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
  type ILLM,
  type ILLMRouter,
  type ILogger,
  type LLMMessage,
  type LLMTool,
  type LLMToolCallOptions,
  type LLMTier,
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
  computeGatewaySettledCostFemto,
  createGatewayQuotaEngine,
  estimateGatewayCostHold,
  estimateTextTokens,
  evaluatePlatformAppLlmModelGrant,
  finalizeFailedQuotaReservations,
  isPlatformAppRecordActive,
  resolveHeaderScopedAuthContext,
  settleAllActiveQuotaReservations,
  type ActiveQuotaReservation,
  type GatewayCostEstimate,
} from './budget-guard.js';

export interface LLMGatewayRouteOptions {
  authEnabled?: boolean;
  quotaEngine?: QuotaGovernanceEngine;
  platformApps?: PlatformAppsStore;
  pdp?: IPolicyDecisionPoint | UnifiedPolicyDecisionPoint;
  installationId?: string;
  pricingConfig?: UsagePricingConfig;
  now?: () => number;
}

// ── Tier resolution ───────────────────────────────────────────────────────

interface ResolvedLLMTarget {
  adapter: ILLM;
  primaryModel?: string;
  candidateModels: string[];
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

/**
 * Resolve tier to a concrete ILLM adapter via LLMRouter.
 * If no router (single-adapter setup), returns platform.llm directly.
 */
async function resolveLLMForTier(tier: LLMTier): Promise<ResolvedLLMTarget | undefined> {
  const llm = platform.llm;
  if (!llm) {
    return undefined;
  }

  if (isLLMRouter(llm)) {
    const binding = await llm.resolveAdapter({ tier });
    const candidateModels: string[] = [];
    if (typeof binding.model === 'string') {
      candidateModels.push(binding.model);
    }
    candidateModels.push(...readOptionalFallbackModels(binding));
    return {
      adapter: binding.adapter,
      primaryModel: typeof binding.model === 'string' ? binding.model : undefined,
      candidateModels,
    };
  }

  const modelCandidate = 'model' in llm ? (llm as { model?: unknown }).model : undefined;
  const singleModel = typeof modelCandidate === 'string' ? modelCandidate : undefined;
  return {
    adapter: llm,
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
      const resolvedTarget = await resolveLLMForTier(req.model);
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

          costEstimate = estimateGatewayCostHold({
            resource: 'llm',
            model: resolvedModel,
            serializedRequest,
            messageCount: req.messages.length,
            toolCount: req.tools?.length ?? 0,
            maxOutputTokens: requestedMaxTokens,
            pricingConfig: options?.pricingConfig,
          });

          activeReservations = await admitAndDispatchGatewayReservations({
            engine: quotaEngine,
            billing,
            specs: [
              {
                resource: 'llm',
                metric: 'llm.tokens',
                requestedHoldFemto: BigInt(estimatedTotalTokens),
                pricingRevision: 'gateway-v1',
                model: resolvedModel,
                actorScopeType: isPlatformApp ? 'app' : undefined,
              },
              {
                resource: 'llm',
                metric: 'ai.cost_nano_usd',
                requestedHoldFemto: costEstimate.holdFemto,
                pricingRevision: 'gateway-v1',
                model: resolvedModel,
                isPriced: costEstimate.isPriced,
                ...(costEstimate.fallbackHoldTokens !== undefined
                  ? { fallbackHoldTokens: costEstimate.fallbackHoldTokens }
                  : {}),
                actorScopeType: isPlatformApp ? 'app' : undefined,
              },
            ],
            now,
            verifyActiveCredential: isPlatformApp
              ? async () => {
                  const live = await options?.platformApps?.findActiveById(
                    appId,
                    auth.namespaceId,
                  );
                  if (!isPlatformAppRecordActive(live, now())) {
                    return {
                      ok: false,
                      status: 401,
                      reason: 'platform_app_revoked_or_expired',
                    };
                  }
                  return { ok: true };
                }
              : undefined,
          });
          const costFallback = activeReservations.find(
            (r) => r.metric === 'ai.cost_nano_usd' && r.fallbackFemtoPerToken !== undefined,
          )?.fallbackFemtoPerToken;
          if (costFallback !== undefined) {
            costEstimate.fallbackFemtoPerToken = costFallback;
          }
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

async function handleCompletionRequest(
  reply: FastifyReply,
  llm: ILLM,
  req: ChatCompletionRequest,
  requestId: string,
  estimatedInputTokens: number,
  pinnedMaxTokens: number,
  activeReservations: ActiveQuotaReservation[],
  costEstimate: GatewayCostEstimate,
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
    const totalTokens = BigInt(result.usage.promptTokens + result.usage.completionTokens);
    const settledCostFemto = computeGatewaySettledCostFemto({
      resource: 'llm',
      response: result,
      estimate: costEstimate,
      fallbackInputTokens: estimatedInputTokens,
      fallbackOutputTokens: result.usage.completionTokens,
    });
    await settleAllActiveQuotaReservations(
      activeReservations,
      (entry) => (entry.metric === 'ai.cost_nano_usd' ? settledCostFemto : totalTokens),
      now(),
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
  const totalTokens = BigInt(result.usage.promptTokens + result.usage.completionTokens);
  const settledCostFemto = computeGatewaySettledCostFemto({
    resource: 'llm',
    response: result,
    estimate: costEstimate,
    fallbackInputTokens: estimatedInputTokens,
    fallbackOutputTokens: result.usage.completionTokens,
  });
  await settleAllActiveQuotaReservations(
    activeReservations,
    (entry) => (entry.metric === 'ai.cost_nano_usd' ? settledCostFemto : totalTokens),
    now(),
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

  const streamOptions: Parameters<ILLM['stream']>[1] & {
    requireZeroLiabilityForRetry?: boolean;
    beforeUpstreamAttempt?: (attempt: number) => Promise<void>;
  } = {
    systemPrompt,
    temperature: req.temperature,
    maxTokens: pinnedMaxTokens,
    stop: normalizeStop(req.stop),
    requireZeroLiabilityForRetry: true,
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

    const outputTokens = streamedBytes > 0 ? streamedBytes : 0;
    const totalTokens = BigInt(estimatedInputTokens + outputTokens);
    const settledCostFemto = computeGatewaySettledCostFemto({
      resource: 'llm',
      response: undefined,
      estimate: costEstimate,
      fallbackInputTokens: estimatedInputTokens,
      fallbackOutputTokens: outputTokens,
    });
    if (!finalized) {
      finalized = true;
      await settleAllActiveQuotaReservations(
        activeReservations,
        (entry) => (entry.metric === 'ai.cost_nano_usd' ? settledCostFemto : totalTokens),
        now(),
      );
    }

    // Finish chunk
    writeChunk({
      id: requestId,
      object: 'chat.completion.chunk',
      created,
      model: req.model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });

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
