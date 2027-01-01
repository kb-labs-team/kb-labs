import { REPORT_OUTCOMES } from '../../contracts/index.js';
import { evaluateDelegatedOutcome } from './delegated-outcome.js';
/**
 * SDKAgentRunner — clean agent implementation via AgentSDK.
 *
 * Composition:
 *   AgentSDK state  →  SDKAgentRunner  →  ObservabilityMiddleware (events + file tracking)
 *                                      →  BudgetMiddleware (token budget enforcement)
 *                                      →  ContextFilterMiddleware (sliding window + truncation)
 *                                      →  FactSheetMiddleware (structured working memory)
 *                                      →  ProgressMiddleware (stuck/loop detection)
 *                                      →  TodoSyncMiddleware (feature-flagged)
 *                                      →  SearchSignalMiddleware (feature-flagged)
 *                                      →  ReflectionMiddleware (feature-flagged)
 *                                      →  TaskClassifierMiddleware (feature-flagged)
 *                                      →  MiddlewarePipeline
 *                                      →  ToolManager (ToolPacks)
 *                                      →  ToolExecutor  (guards + processors)
 *                                      →  LoopContextImpl
 *                                      →  ExecutionLoop (LinearExecutionLoop)
 *                                      →  SubAgentOrchestrator (child agents)
 *
 * Tier escalation:
 *   - Runner iterates small → medium → large
 *   - If LoopResult.outcome === 'escalate', move to next tier
 *   - If LoopResult.outcome === 'complete', build TaskResult and return
 *
 * Mode routing:
 *   - mode === 'execute' → run the loop directly
 *   - any other mode    → delegate to getModeHandler() (plan/edit/debug)
 *     getModeHandler still needs a ToolRegistry for legacy mode handlers.
 *     We bridge via a thin ToolRegistry adapter wrapping ToolManager.
 *
 * Observability (from AgentConfig):
 *   - onEvent   → forwarded via ObservabilityMiddleware (agent:start/end, llm:*, tool:*, etc.)
 *   - memory    → context injected into system prompt via SystemPromptBuilder
 *   - conversationHistory → injected into messages before first user turn
 *   - filesRead/Modified/Created → tracked by ObservabilityMiddleware in run.meta
 *   - workingDir → WorkspaceDiscovery enriches system prompt with repo map
 */

import { randomUUID } from 'node:crypto';
import {
  useLLM,
  useAnalytics,
  useLogger,
  useQuotas,
  type ErrorEnvelope,
  type LLMMessage,
} from '@kb-labs/sdk';
import { AGENT_ANALYTICS_EVENTS } from '../../contracts/index.js';
import type { AgentConfig, LLMTier, TaskResult, SpawnAgentRequest, SpawnAgentResult, SubAgentPreset } from '../../contracts/index.js';
import { beforeValidation, settleRun } from '../execution/settle-run.js';
import { capabilityFilter, CORE_CAPABILITIES, type ToolLimits } from '../../tools/capabilities.js';
import type { AgentSDK, IAgentRunner, LoopOutput } from '../../sdk/index.js';
import { RuntimeEngine, resolveRuntimeProfile, resolveRuntimeMode } from '../../runtime/index.js';
import { SessionArtifactStore } from '../../store/index.js';
import { LinearExecutionLoop } from '../execution/linear-execution-loop.js';
import { createApproachingQuotaTracker, type QuotaExceededHookPayload } from '../execution/quota-helpers.js';
import { createDefaultRunEvaluator } from '../execution/default-run-evaluator.js';
import { MiddlewarePipeline } from '../middleware/pipeline.js';
import { ToolManager, resolveRequiredToolRbacPermission } from '../tools/tool-manager.js';
import { runPlanTool } from '../tools/run-plan.js';
import type { VerificationProfile } from '../tools/verification-profile.js';
import { createCoreToolPack } from '../tools/core-tool-pack.js';
import { authorizeTool, hasGrantedToolScope, mayRunWithoutConfirmation, type ToolAuthorityRequest } from '../tools/tool-authority.js';
import { toolCallTouchesBuildManifest } from '../tools/safe-commands.js';
import { assessToolRisk } from '../tools/tool-policy-runtime.js';
import { collectProjectInstructions, listProjectSkills } from '../prompt/project-instructions.js';
import { SUB_AGENT_PRESETS } from '../../tools/config.js';
import { SystemPromptBuilder } from '../prompt/system-prompt-builder.js';

import { createRunContext } from './run-context.js';
import { ToolExecutor } from './tool-executor.js';
import { isToolPermittedByAccessProfile } from '../tools/access-profile.js';
import { RunToolLoading } from './run-tool-loading.js';
import { LoopContextImpl } from './loop-context.js';
import { ObservabilityMiddleware } from '../middleware/builtin/observability-middleware.js';
import { ContextFilterMiddleware } from '../middleware/builtin/context-filter-middleware.js';
import { BudgetMiddleware } from '../middleware/builtin/budget-middleware.js';
import { ProgressMiddleware } from '../middleware/builtin/progress-middleware.js';
import { FactSheetMiddleware } from '../middleware/builtin/factsheet-middleware.js';
import { AnalyticsMiddleware } from '../middleware/builtin/analytics-middleware.js';
import { ChangeTrackingMiddleware, getFileChangeSummaries } from '../middleware/builtin/change-tracking-middleware.js';
import { TaskMiddleware } from '../middleware/builtin/task-middleware.js';
import { discoverWorkspace } from '../execution/workspace-discovery.js';
import { PendingOperations } from '../tools/pending-operations.js';
import { ToolInputNormalizer } from '../tools/tool-input-normalizer.js';
import { createAsyncTaskToolPack } from '../tools/async-task-pack.js';
import { SessionManager } from '../planning/session-manager.js';
import { automaticCompactionPrefix, retainPreFallbackAnswer, conversationTurnText, CONVERSATION_SUMMARY_HEADER, replayTokens, ContextHistory, DEFAULT_CONTEXT_SETTINGS, shouldAutoCompact } from '../planning/context-history.js';
import { summarizeContext } from '../planning/context-summary.js';
import { RunMetricsEmitter, getKpiBaselineKey } from '../analytics/index.js';
import type { RunKpiPayload } from '../analytics/index.js';
import { createSessionMemoryBridge } from './session-memory-bridge.js';

// ─────────────────────────────────────────────────────────────────────────────
// Tier escalation order
// ─────────────────────────────────────────────────────────────────────────────

const TIER_ORDER: LLMTier[] = ['small', 'medium', 'large'];

function nextTier(current: LLMTier): LLMTier | undefined {
  const idx = TIER_ORDER.indexOf(current);
  return idx >= 0 && idx < TIER_ORDER.length - 1 ? TIER_ORDER[idx + 1] : undefined;
}

type TierMetrics = {
  durationMs: number;
  toolCallsTotal: number;
  toolSuccessCount: number;
  toolErrorCount: number;
};

type TierResult = TaskResult & {
  _escalated?: boolean;
  _escalationReason?: string;
  _metrics: TierMetrics;
};

// ─────────────────────────────────────────────────────────────────────────────
// SDKAgentRunner
// ─────────────────────────────────────────────────────────────────────────────

async function lacksConfirmationChannel(policy: AgentConfig['toolPolicy']): Promise<boolean> {
  if (policy?.mode !== 'ask') { return false; }
  if (!policy.confirm) { return true; }
  if (!policy.canConfirm) { return false; }
  try { return !await policy.canConfirm(); }
  catch { return true; }
}

export class SDKAgentRunner implements IAgentRunner {
  readonly agentId: string;

  private readonly abortController: AbortController;
  private readonly injectedMessages: Array<{ message: LLMMessage; onApplied?: () => void }> = [];
  private readonly runMetricsEmitter = new RunMetricsEmitter();
  /** Accumulated token count for the current execution. Promoted to class field for budget cap access by spawnChildAgent. */
  private totalTokens = 0;
  private priorTierTokens = 0;
  private priorTierIterations = 0;

  constructor(
    private readonly config: AgentConfig,
    private readonly sdk: AgentSDK,
    private readonly delegationDepth = 0,
  ) {
    this.agentId = config.agentId ?? randomUUID();
    this.abortController = new AbortController();

    // Honor parent abort signal
    if (config.abortSignal) {
      if (config.abortSignal.aborted) { this.abortController.abort(); }
      else { config.abortSignal.addEventListener('abort', () => this.abortController.abort(), { once: true }); }
    }
  }

  // ── IAgentRunner API ────────────────────────────────────────────────────────

  async execute(task: string): Promise<TaskResult> {
    const mode = this.config.mode?.mode ?? 'execute';

    const runtimeProfile = resolveRuntimeProfile(this.sdk, resolveRuntimeMode(mode));
    if (runtimeProfile.completionPolicy?.requireValidatorsToPass) {
      if (!this.config.sessionId) {
        return this.failResult('Required validation needs a session runtime.', 0);
      }
      if (!runtimeProfile.outputValidators?.length) {
        return this.failResult('Required validation needs a registered output validator.', 0);
      }
    }

    const profileTools = runtimeProfile.toolPolicy?.allowedToolNames;
    const allowedTools = profileTools?.filter(name => !this.config.allowedTools || this.config.allowedTools.includes(name))
      ?? this.config.allowedTools;

    // Non-execute modes delegate to ModeHandler — each handler owns its lifecycle.
    if (mode !== 'execute') {
      const policy = runtimeProfile.toolPolicy;
      const permits = capabilityFilter(policy);
      const scoped = policy?.allowedCapabilities || policy?.blockedCapabilities?.length
        ? (allowedTools ?? Object.keys(CORE_CAPABILITIES)).filter(name => permits(CORE_CAPABILITIES[name]))
        : allowedTools;
      return this.runWithModeHandler(task, scoped, policy?.access === 'read-only');
    }

    let profile: VerificationProfile | undefined;
    const request = this.config.verification;
    if (request && !this.config.parentAgentId) {
      try {
        profile = await request.open(this.config.workingDir, request.selection, this.abortController.signal);
        const checker = profile.pack.tools.find(tool => tool.definition.function.name === profile?.name);
        if (!checker?.verification || profile.pack.source === 'mcp') {
          await profile.close();
          return this.failResult('Required verification has no trusted evidence rule.', 0);
        }
      } catch (error) {
        const reason = error instanceof Error && !('code' in error) ? error.message : 'Check the selected verification scope.';
        return this.failResult('Cannot initialize verification. ' + reason, 0);
      }
    }
    try {
      return await this.runExecuteMode(task, profile, { ...runtimeProfile.toolPolicy, allowedToolNames: allowedTools });
    } finally {
      await profile?.close();
    }
  }

  requestStop(): void {
    this.abortController.abort();
  }

  injectUserContext(message: string, onApplied?: () => void): void {
    this.injectedMessages.push({ message: { role: 'user', content: message }, onApplied });
  }

  // ── Execute mode: tier escalation loop ─────────────────────────────────────

  private async runExecuteMode(task: string, profile?: VerificationProfile, limits?: ToolLimits): Promise<TaskResult> {
    this.priorTierTokens = 0;
    this.priorTierIterations = 0;
    this.runMetricsEmitter.reset();
    const startTier: LLMTier = this.config.tier ?? 'medium';
    let currentTier = startTier;
    let tiersUsed = 0;
    let aggregateDurationMs = 0;
    let aggregateToolCalls = 0;
    let aggregateToolSuccesses = 0;
    let aggregateToolErrors = 0;
    let aggregateTokens = 0;
    let aggregateIterations = 0;
    const filesRead = new Set<string>();
    const filesModified = new Set<string>();
    const filesCreated = new Set<string>();

    while (true) {
      const result = await this.executeWithTier(task, currentTier, profile, limits);
      tiersUsed += 1;
      aggregateDurationMs += result._metrics.durationMs;
      aggregateToolCalls += result._metrics.toolCallsTotal;
      aggregateToolSuccesses += result._metrics.toolSuccessCount;
      aggregateToolErrors += result._metrics.toolErrorCount;
      aggregateTokens += result.tokensUsed;
      aggregateIterations += result.iterations;
      for (const path of result.filesRead) {filesRead.add(path);}
      for (const path of result.filesModified) {filesModified.add(path);}
      for (const path of result.filesCreated) {filesCreated.add(path);}

      const withinIterations = aggregateIterations < this.config.maxIterations;
      const budget = this.config.tokenBudget;
      const maxTokens = budget?.maxTokens ?? 0;
      const withinTokens = !budget?.enabled || maxTokens <= 0 ||
        aggregateTokens < maxTokens * (budget.hardLimitRatio ?? 1);
      if (result._escalated && this.config.enableEscalation !== false && withinIterations && withinTokens) {
        const candidate = nextTier(currentTier);
        const next = candidate && TIER_ORDER.indexOf(candidate) <= TIER_ORDER.indexOf(this.config.maxTier ?? 'large') ? candidate : undefined;
        if (next) {
          const logger = useLogger();
          logger.info(`[SDKAgentRunner] Escalating: ${currentTier} → ${next}`);
          await this.recordTierEscalation(
            currentTier,
            next,
            result._escalationReason ?? result.summary,
            result.iterations,
            task,
          );
          this.config.onEvent?.({
            type: 'status:change',
            timestamp: new Date().toISOString(),
            agentId: this.agentId,
            parentAgentId: this.config.parentAgentId,
            data: { status: 'analyzing', message: `Tier escalation: ${currentTier} → ${next}. ${result._escalationReason ?? result.summary}` },
            metadata: { modelRouting: { tier: next, effort: this.config.reasoningEffort ?? 'default', reason: result._escalationReason ?? result.summary } },
          });
          currentTier = next;
          this.priorTierTokens = aggregateTokens;
          this.priorTierIterations = aggregateIterations;
          continue;
        }
        // Already at highest tier — return whatever we got
        const { _escalated: _, _escalationReason: __, _metrics: ___, ...taskResult } = result;
        const finalResult: TaskResult = {
          ...taskResult,
          iterations: aggregateIterations,
          tokensUsed: aggregateTokens,
          filesRead: [...filesRead],
          filesModified: [...filesModified],
          filesCreated: [...filesCreated],
        };
        await this.emitRunKpis(task, startTier, currentTier, tiersUsed, finalResult, {
          durationMs: aggregateDurationMs,
          toolCallsTotal: aggregateToolCalls,
          toolSuccessCount: aggregateToolSuccesses,
          toolErrorCount: aggregateToolErrors,
        });
        return finalResult;
      }

      const { _escalated: _, _escalationReason: __, _metrics: ___, ...taskResult } = result;
      const finalResult: TaskResult = {
        ...taskResult,
        iterations: aggregateIterations,
        tokensUsed: aggregateTokens,
        filesRead: [...filesRead],
        filesModified: [...filesModified],
        filesCreated: [...filesCreated],
      };
      await this.emitRunKpis(task, startTier, currentTier, tiersUsed, finalResult, {
        durationMs: aggregateDurationMs,
        toolCallsTotal: aggregateToolCalls,
        toolSuccessCount: aggregateToolSuccesses,
        toolErrorCount: aggregateToolErrors,
      });
      return finalResult;
    }
  }

  // ── Single-tier execution ───────────────────────────────────────────────────

  private async executeWithTier(
    task: string,
    tier: LLMTier,
    profile?: VerificationProfile,
    limits?: ToolLimits,
  ): Promise<TierResult> {
    const logger = useLogger();
    const tierStartedAt = Date.now();
    let toolSuccessCount = 0;
    let toolErrorCount = 0;
    let toolCallsTotal = 0;
    let runDurationMs = 0;
    const runtimeStore = this.config.sessionId
      ? new SessionArtifactStore(this.config.sessionStorageDir ?? this.config.workingDir)
      : null;
    const runtimeEngine = this.config.sessionId && runtimeStore
      ? new RuntimeEngine(this.sdk, runtimeStore)
      : null;

    // ── 1. LLM ───────────────────────────────────────────────────────────────
    const llm = useLLM({ tier });
    if (!llm?.chatWithTools) {
      return this.withMetrics(
        this.failResult(`LLM tier "${tier}" not available or doesn't support tool calling`, 0),
        { durationMs: Date.now() - tierStartedAt, toolCallsTotal: 0, toolSuccessCount: 0, toolErrorCount: 0 },
      );
    }
    const capabilities = await Promise.resolve().then(() => llm.getProtocolCapabilities?.()).catch(() => undefined);
    const window = capabilities?.contextWindowTokens;
    const modelWindowTokens = typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : null;
    if (this.config.reasoningEffort) {
      if (!capabilities?.reasoningEfforts?.includes(this.config.reasoningEffort)) {
        return this.withMetrics(
          this.failResult(`Reasoning effort "${this.config.reasoningEffort}" is unavailable for tier "${tier}"`, 0),
          { durationMs: Date.now() - tierStartedAt, toolCallsTotal: 0, toolSuccessCount: 0, toolErrorCount: 0 },
        );
      }
    }

    // ── 2. ToolManager ───────────────────────────────────────────────────────
    const toolManager = new ToolManager({
      ...(this.config.rbac ? { rbac: this.config.rbac } : {}),
      onToolExecuted: async (tool, input, result) => {
        if (tool.source === 'mcp') { return; }
        if (toolCallTouchesBuildManifest(tool.shortName, input, result)) {
          await this.config.toolPolicy?.onManifestTouched?.();
        }
      },
      authorize: async (tool, input, mcpTarget) => {
        if (tool.shortName === 'report') { await runtimeEngine?.waitForEvidence(); }
        return this.authorizeToolCall({
          name: tool.shortName, readOnly: tool.readOnly, capability: tool.capability, input,
          isMcp: tool.source === 'mcp', mcpTarget,
          scopedVerification: profile?.isolated === true && tool.packId === profile.pack.id && tool.shortName === profile.name,
        });
      },
      onAudit: (toolName, packId) => {
        logger?.debug?.(`[audit] pack=${packId} tool=${toolName}`);
      },
    });

    for (const pack of this.sdk.packs) {
      toolManager.register(pack);
    }

    const offerPlan = !this.config.parentAgentId && !toolManager.hasTool('update_plan');
    if (offerPlan) {
      toolManager.register({id: 'run-plan', namespace: 'run-plan', version: '1.0.0', priority: 100,
        conflictPolicy: 'error', tools: [runPlanTool]});
    }
    if (profile) { toolManager.register(profile.pack); }

    // Register async task tools (only for parent agents that can spawn sub-agents)
    const taskMw = new TaskMiddleware({
      maxConcurrent: 5,
      maxQueueSize: 20,
      depth: this.delegationDepth,
      maxDepth: 3,
      signal: this.abortController.signal,
      onStart: (id, index) => {
        try {
          this.config.onEvent?.({
            type: 'subtask:start', timestamp: new Date().toISOString(),
            agentId: this.agentId, parentAgentId: this.config.parentAgentId,
            data: { subtaskId: id, description: 'Delegated task', index, total: index },
          });
        } catch { /* Observability must not affect execution. */ }
      },
      onEnd: (id, success, cancelled) => {
        try {
          this.config.onEvent?.({
            type: 'subtask:end', timestamp: new Date().toISOString(),
            agentId: this.agentId, parentAgentId: this.config.parentAgentId,
            data: { subtaskId: id, success, cancelled },
          });
        } catch { /* Observability must not affect execution. */ }
      },
    });
    taskMw.setSpawnFn((req, signal, id) => this.spawnChildAgent(req, signal, id));
    toolManager.register(createAsyncTaskToolPack(taskMw));

    await toolManager.initializeAll();

    // Apply after registration so built-ins and pack tools share the same scope.
    toolManager.applyAllowlist(limits?.allowedToolNames, limits);

    if (profile && toolManager.getTool(profile.name)?.packId !== profile.pack.id) {
      await toolManager.disposeAll();
      return this.withMetrics(
        this.failResult('Required verification is unavailable in this run.', 0),
        { durationMs: Date.now() - tierStartedAt, toolCallsTotal: 0, toolSuccessCount: 0, toolErrorCount: 0 },
      );
    }

    // ── 3. ToolExecutor (normalizers + guards + processors) ───────────────────
    const coreNormalizer = new ToolInputNormalizer({
      workingDir: this.config.workingDir,
    });
    const toolExecutor = new ToolExecutor(
      toolManager,
      this.sdk.guards,
      this.sdk.outputProcessors,
      [coreNormalizer, ...this.sdk.inputNormalizers],
      this.config.workingDir,
    );

    // ── 4. Core middlewares ───────────────────────────────────────────────────

    // Reset token counter for this tier attempt (class field for budget cap access)
    this.totalTokens = 0;

    // ObservabilityMiddleware — events + file tracking (order=5)
    const runtimeAwareOnEvent: AgentConfig['onEvent'] = (event) => {
      const activeProfile = runtimeEngine?.getActiveProfile();
      if (activeProfile?.completionPolicy?.requireValidatorsToPass || activeProfile?.resultMappers?.length) {
        const safe = beforeValidation(event);
        if (!safe) { return; }
        event = safe;
      }
      const initialRoute = event.type === 'agent:start' && tier === this.config.tier && this.config.modelRoutingReason;
      if ((this.config.parentAgentId || initialRoute) && !event.metadata?.modelRouting) {
        event = { ...event, metadata: { ...event.metadata, modelRouting: {
          tier, effort: this.config.reasoningEffort ?? 'default',
          reason: this.config.modelRoutingReason ?? 'Inherited from parent',
        } } };
      }
      if (runtimeEngine && this.config.sessionId) {
        void runtimeEngine.recordEvent({ ...event, sessionId: event.sessionId || this.config.sessionId });
      }
      void this.config.onEvent?.(event);
    };

    const observabilityMw = new ObservabilityMiddleware(
      this.agentId,
      this.config.parentAgentId,
      this.config.sessionId,
      runtimeAwareOnEvent,
      () => this.totalTokens,
    );

    // BudgetMiddleware — token enforcement (order=10)
    // Default: 1M tokens per run. Token budget is the primary execution control;
    // maxIterations is only a safety net.
    const budgetCfg = this.config.tokenBudget;
    const defaultMaxTokens = 1_000_000;
    const budgetMw = new BudgetMiddleware(
      {
        active: true,
        maxTokens: budgetCfg?.maxTokens ?? defaultMaxTokens,
        softLimitRatio: budgetCfg?.softLimitRatio ?? 0.8,
        hardLimitRatio: budgetCfg?.hardLimitRatio ?? 1.0,
        hardStop: budgetCfg?.hardStop ?? false,
        forceSynthesisOnHardLimit: budgetCfg?.forceSynthesisOnHardLimit ?? true,
      },
      () => this.totalTokens + this.priorTierTokens,
    );

    // ContextFilterMiddleware — sliding window + output truncation + compaction (order=15)
    const onTokensConsumed = (delta: number) => { this.totalTokens += delta; };
    const contextFilterMw = new ContextFilterMiddleware({
      onTokensConsumed,
      slidingWindowSize: 10,
      enableCompaction: true,
      compactionThreshold: Math.min(DEFAULT_CONTEXT_SETTINGS.threshold,
        modelWindowTokens ? Math.floor(modelWindowTokens * 0.6) : DEFAULT_CONTEXT_SETTINGS.threshold),
    });

    // FactSheetMiddleware — structured working memory (order=20)
    const factSheetMw = new FactSheetMiddleware({
      onTokensConsumed,
      persistDir: this.config.sessionId
        ? `${this.config.sessionStorageDir ?? this.config.workingDir}/.kb/memory/sessions/${this.config.sessionId}`
        : undefined,
      summarizationInterval: 5,
    });

    // ChangeTrackingMiddleware — file snapshot capture + rollback support (order=8)
    const changeTrackingMw = new ChangeTrackingMiddleware({
      agentId: this.agentId,
      sessionId: this.config.sessionId,
      workingDir: this.config.workingDir,
    });

    // ProgressMiddleware — stuck/loop detection (order=50)
    const progressMw = new ProgressMiddleware(4, {
      onStuck: (iteration, iters) => {
        logger?.warn?.(`[progress] stuck at iteration ${iteration} (${iters} iters without progress)`);
      },
      onLoop: (iteration, calls) => {
        logger?.warn?.(`[progress] loop detected at iteration ${iteration}: ${calls.join(', ')}`);
      },
    });
    const analytics = this.getAnalytics();
    const analyticsMw = new AnalyticsMiddleware({
      onToolOutcome: (outcome) => {
        toolCallsTotal += 1;
        if (outcome.success) {
          toolSuccessCount += 1;
        } else {
          toolErrorCount += 1;
        }
        this.runMetricsEmitter.trackToolOutcome(
          {
            toolName: outcome.toolName,
            success: outcome.success,
            durationMs: outcome.durationMs ?? 0,
            errorCode: outcome.errorCode,
          },
          {
            analytics,
            toolCalledEvent: AGENT_ANALYTICS_EVENTS.TOOL_CALLED,
            log: (msg: string) => logger?.warn?.(msg),
          },
        );
      },
      onRunComplete: (metrics) => {
        runDurationMs = metrics.durationMs;
      },
    });

    // ── 5. MiddlewarePipeline ────────────────────────────────────────────────
    // sdk.middlewares = optional extras registered by the caller (TodoSync, Reflection, etc.)
    const featureFlags = {
      twoTierMemory: true, todoSync: true, searchSignal: true,
      reflection: true, taskClassifier: true, smartSummarizer: true,
      tierEscalation: this.config.enableEscalation !== false,
    };
    const pending = new PendingOperations();
    const pipeline = new MiddlewarePipeline(
      [observabilityMw, pending, changeTrackingMw, budgetMw, contextFilterMw, factSheetMw, taskMw, progressMw, analyticsMw, ...this.sdk.middlewares],
      {
        featureFlags,
        onError: (middlewareName, hookName, error) => {
          const msg = error instanceof Error ? error.message : String(error);
          logger?.warn?.(`[middleware] ${middlewareName}.${hookName} failed (fail-open): ${msg}`);
        },
      },
    );

    // ── 8. RunContext ──────────────────────────────────────────────────────
    const requestId = randomUUID();
    // Keep the public run identity across tier attempts and direct answers.
    const runId = this.config.runId ?? requestId;
    const noChannel = await lacksConfirmationChannel(this.config.toolPolicy);
    const toolLoading = new RunToolLoading(toolManager, [
      ...(this.config.toolPolicy?.accessProfile === 'dev' && this.config.mode?.mode !== 'plan' && !this.config.parentAgentId
        ? ['fs_write', 'fs_patch', 'fs_replace'] : []),
      ...(profile ? [profile.name] : []),
      ...(offerPlan && profile?.changedOnly ? ['update_plan'] : []),
      ...(this.config.eagerToolNames ?? []), ...(this.config.parentAgentId ? ['ask_parent'] : []),
    ], (this.config.mode?.mode ?? 'execute') === 'execute' && !this.config.parentAgentId,
    tool => {
      const access = { name: tool.shortName, capability: tool.capability, readOnly: tool.readOnly, isMcp: tool.source === 'mcp' };
      const decision = isToolPermittedByAccessProfile(this.config.toolPolicy?.accessProfile ?? 'all', access);
      if (!decision.allowed) { return decision.reason ?? 'Blocked by thread access profile'; }
      if (noChannel && !mayRunWithoutConfirmation({
        ...access, withinGrantedScope: hasGrantedToolScope(tool.shortName, tool.capability),
      }, Boolean(this.config.toolPolicy?.isApproved))) {
        return 'Tool policy: This operation requires confirmation. No confirmation channel is available.';
      }
      return undefined;
    });
    const tools = toolLoading.getTools();

    const { run, messages } = createRunContext({
      config: { ...this.config, maxIterations: Math.max(1, this.config.maxIterations - this.priorTierIterations) },
      tier,
      tools,
      abortController: this.abortController,
      requestId,
    });
    (run as { task: string }).task = task;
    if (profile) { run.meta.set('verification', 'guidance', profile.guidance); }
    if (profile?.changedOnly) { run.meta.set('verification', 'changedOnly', true); }

    // ── 10. System prompt (memory + workspace discovery) ──────────────────────
    const workspaceDiscovery = await discoverWorkspace(this.config.workingDir).catch(() => null);
    const sessionManager = this.config.sessionId
      ? new SessionManager(this.config.sessionStorageDir ?? this.config.workingDir)
      : null;
    if (runtimeEngine && this.config.sessionId) {
      await runtimeEngine.loadOrCreateKernel({
        sessionId: this.config.sessionId,
        workingDir: this.config.workingDir,
        mode: this.config.mode?.mode ?? 'execute',
        task,
      });
    }
    const finish = async (output: LoopOutput): Promise<TierResult> => {
      // Read file tracking from run.meta (populated by ObservabilityMiddleware)
      const filesRead = run.meta.get<string[]>('files', 'read') ?? [];
      const filesModified = run.meta.get<string[]>('files', 'modified') ?? [];
      const filesCreated = run.meta.get<string[]>('files', 'created') ?? [];

      // Read file change summaries from run.meta (populated by ChangeTrackingMiddleware)
      const fileChanges = getFileChangeSummaries(run);

      const quotaExceeded = run.meta.get<QuotaExceededHookPayload>('quota', 'exceeded');
      const outputErrorEnvelope =
        (output.metadata?.['errorEnvelope'] as ErrorEnvelope | undefined) ?? quotaExceeded?.envelope;
      const isQuotaExceeded = output.reasonCode === 'quota_exceeded';

      const initial: TaskResult = {
        success: output.success,
        changeVerification: profile
          ? { tool: profile.name, status: run.meta.get<'pending' | 'passed' | 'failed'>('verification', 'status') ?? 'pending' }
          : filesModified.length || filesCreated.length || fileChanges.length ? { status: 'unverified' } : undefined,
        summary: output.answer,
        filesCreated,
        filesModified,
        filesRead,
        iterations: Math.max(1, run.iteration),
        tokensUsed: this.totalTokens,
        sessionId: this.config.sessionId,
        stopReasonCode: output.reasonCode,
        ...(outputErrorEnvelope ? { errorEnvelope: outputErrorEnvelope } : {}),
        ...(isQuotaExceeded ? { resumable: true, error: outputErrorEnvelope?.message ?? output.answer } : {}),
        fileChanges: fileChanges.length > 0 ? fileChanges : undefined,
        metrics: {
          stopReasonCode: output.reasonCode,
          repeatNoEvidenceCount: run.meta.get<number>('loop', 'repeatNoEvidenceCount') ?? 0,
          repeatNoEvidenceRate:
            run.iteration > 0
              ? (run.meta.get<number>('loop', 'repeatNoEvidenceCount') ?? 0) / run.iteration
              : 0,
          convergenceRecommendation: run.meta.get<string>('evaluation', 'lastRecommendation') ?? 'continue',
          convergenceReadinessScore: run.meta.get<number>('evaluation', 'lastReadinessScore') ?? 0,
          convergenceEvidenceGain: run.meta.get<number>('evaluation', 'lastEvidenceGain') ?? 0,
        },
      };

      initial.reportOutcome = REPORT_OUTCOMES.find(value => value === output.metadata?.['outcome']);
      const unresolved = pending.error();
      if (initial.success && unresolved) {
        initial.success = false;
        initial.summary = unresolved;
        initial.error = unresolved;
        initial.metrics = { ...initial.metrics, stopReasonCode: 'report_incomplete' };
      }
      const result = await settleRun(runtimeEngine, initial, this.config, task, runId, run.abortSignal, { ...output.metadata });
      run.meta.set('agent', 'finalAnswer', result.summary);
      run.meta.set('agent', 'success', result.success);
      run.meta.set('agent', 'iterations', result.iterations);
      if (result.changeVerification) { run.meta.set('agent', 'changeVerification', result.changeVerification); }
      const stopReasonCode = String(result.metrics?.stopReasonCode ?? output.reasonCode);
      if (isQuotaExceeded && quotaExceeded) {
        await pipeline.onQuotaExceeded(run, quotaExceeded);
      }
      await pipeline.onStop(
        run,
        stopReasonCode,
        isQuotaExceeded || outputErrorEnvelope
          ? { reasonCode: stopReasonCode, errorEnvelope: outputErrorEnvelope }
          : undefined,
      );
      if (result.success) { await pipeline.onComplete(run); }
      await toolManager.disposeAll();
      return this.withMetrics({ ...result, tokensUsed: this.totalTokens }, {
        durationMs: runDurationMs || (Date.now() - tierStartedAt),
        toolCallsTotal, toolSuccessCount, toolErrorCount,
      });
    };

    const directAnswer = !profile && runtimeEngine ? await runtimeEngine.tryResolveDirectAnswer([]) : null;
    if (directAnswer) {
      await pipeline.onStart(run);
      run.meta.set('files', 'read', directAnswer.filesRead);
      return finish({ answer: directAnswer.answer, success: true, reasonCode: 'no_tool_calls' });
    }
    const continuityEnabled = !!this.config.sessionId;
    const traceArtifactsContext = continuityEnabled && this.config.sessionId && sessionManager
      ? await sessionManager.getTraceArtifactsContext(this.config.sessionId).catch(() => '')
      : '';
    const {messages: historyMessages, counts} = await this.loadConversationMessages();
    const sessionFactsHint = counts && (counts.user || counts.assistant)
      ? `Prior completed turns (user ${counts.user}, assistant ${counts.assistant}).` : '';
    const currentRequest: LLMMessage = { role: 'user', content: task };
    const runtimePromptContext = runtimeEngine
      ? await runtimeEngine.projectPrompt([...historyMessages, currentRequest])
      : '';

    const promptBuilder = new SystemPromptBuilder();
    try {
      this.config.onEvent?.({
        type: 'status:change', timestamp: new Date().toISOString(), agentId: this.agentId,
        parentAgentId: this.config.parentAgentId,
        data: { status: 'analyzing', message: 'Project instructions and skills discovered' },
        metadata: { projectInstructions: {
          paths: collectProjectInstructions(this.config.workingDir).map(item => item.path),
          skills: listProjectSkills(this.config.workingDir, false, this.config.sessionStorageDir ?? this.config.workingDir),
        } },
      });
    } catch { /* Observability is best effort. */ }

    const systemSections = await promptBuilder.buildWithSources({
      projectReadTools: toolManager.getTools().flatMap(tool =>
        tool.readOnlyHint && tools.some(t => t.name === tool.qualifiedName)
          ? [tool.qualifiedName] : []),
      workingDir: this.config.workingDir,
      sessionRootDir: this.config.sessionStorageDir,
      responseMode: this.config.responseMode ?? 'auto',
      isSubAgent: !!this.config.parentAgentId,
      sessionId: this.config.sessionId,
      currentTask: task,
      workspaceDiscovery: workspaceDiscovery ?? undefined,
    });
    if (profile) {
      systemSections.push({ kind: 'system', name: 'Required verification', text: profile.instructions });
    }
    if (noChannel) {
      systemSections.push({ kind: 'system', name: 'Tool permissions',
        text: 'No confirmation channel is available. Use permitted reads. Operations requiring new approval cannot run. If one is necessary, report incomplete and identify it.' });
    }
    const groups = toolLoading.groups();
    if (groups.length) {
      systemSections.push({ kind: 'system', name: 'Available tool groups', text: `Available tool groups for tool_search: ${groups.join(', ')}.` });
    }
    const systemPrompt = systemSections.map(section => section.text).join('\n\n');

    // ── 11. Initial messages: system + task ──────────────────────────────────
    messages.push({ role: 'system', content: systemPrompt });

    messages.push(...promptBuilder.sessionMessages(historyMessages, currentRequest, [
      runtimePromptContext, sessionFactsHint, traceArtifactsContext,
    ]));

    // ── 12. Loop ──────────────────────────────────────────────────────────────
    const loop = this.sdk.loop ?? new LinearExecutionLoop({
      name: profile?.name, requiredInitially: Boolean(profile), resolve: name => toolManager.getTool(name),
      pendingFailure: () => pending.pendingAfterEdit(),
      operationIdentity: (name, input) => toolManager.operationIdentity(name, input),
    });

    const loopCtx = new LoopContextImpl(
      run,
      messages,
      llm,
      pipeline,
      toolExecutor,
      onTokensConsumed,
      async (activeRun, snapshot) => {
        const runtimeProfileEvaluators = runtimeEngine?.getActiveProfile()?.runEvaluators ?? [];
        const evaluators = [
          ...runtimeProfileEvaluators,
          ...this.sdk.runEvaluators,
          createDefaultRunEvaluator(),
        ];
        let best: Awaited<ReturnType<typeof evaluators[number]['evaluate']>> = null;
        for (const evaluator of evaluators) {
          const result = await evaluator.evaluate({ run: activeRun, snapshot });
          if (!result) {
            continue;
          }
          if (!best || result.readinessScore >= best.readinessScore) {
            best = result;
          }
        }
        return best;
      },
      () => {
        for (const item of this.injectedMessages.splice(0)) {
          messages.push(item.message);
          try { item.onApplied?.(); } catch { /* Notification must not interrupt execution. */ }
        }
      },
      this.config.reasoningEffort,
      {
        tier,
        usageCategory: this.config.parentAgentId ? 'child' : 'main',
        runId: this.config.runId,
        sessionId: this.config.sessionId,
      },
      this.config.sessionId && !this.config.parentAgentId ? {
        root: this.config.sessionStorageDir ?? this.config.workingDir,
        sessionId: this.config.sessionId,
        systemSections,
        mcpToolNames: new Set(toolManager.getTools().filter(tool => tool.source === 'mcp').map(tool => tool.qualifiedName)),
        modelWindowTokens,
      } : undefined,
      toolLoading,
      (() => {
        const quotas = useQuotas();
        const tracker = createApproachingQuotaTracker(80);
        return async () => {
          try {
            const status = await quotas.getStatus({ projectId: this.config.projectId });
            if (tracker.shouldNotify(status) && status) {
              await pipeline.onApproachingQuota(run, status);
            }
          } catch {
            // Quota status polling is advisory and must not break execution.
          }
        };
      })(),
    );

    // Enrich observability with budget + workspace for agent:start trace event
    observabilityMw.startMeta = {
      budget: {
        maxTokens: budgetMw['policy'].maxTokens,
        softLimitRatio: budgetMw['policy'].softLimitRatio,
        hardLimitRatio: budgetMw['policy'].hardLimitRatio,
      },
      workspaceTopology: workspaceDiscovery?.repos.map(r => {
        const rel = r.path.replace(this.config.workingDir + '/', '') || '.';
        return `${rel} (${r.reasons.join(', ')})`;
      }),
      workingDir: this.config.workingDir,
    };

    await pipeline.onStart(run);

    const loopResult = await loop.run(loopCtx);

    // ── 11. Handle escalation ─────────────────────────────────────────────────
    if (loopResult.outcome === 'escalate') {
      await pipeline.onStop(run, 'escalate');
      await toolManager.disposeAll();
      return this.withMetrics({
        ...this.failResult(`Escalating to next tier: ${loopResult.reason}`, run.iteration),
        _escalated: true,
        _escalationReason: loopResult.reason,
      }, {
        durationMs: runDurationMs || (Date.now() - tierStartedAt),
        toolCallsTotal,
        toolSuccessCount,
        toolErrorCount,
      });
    }

    // ── 12. Build TaskResult ──────────────────────────────────────────────────
    // Handle handoff (treat as a failed run — handoff routing not implemented here)
    if (loopResult.outcome === 'handoff') {
      await pipeline.onStop(run, 'handoff');
      await toolManager.disposeAll();
      return this.withMetrics(this.failResult(
        `Agent requested handoff to "${loopResult.toAgent}" (not supported in SDKAgentRunner)`,
        run.iteration,
      ), {
        durationMs: runDurationMs || (Date.now() - tierStartedAt),
        toolCallsTotal,
        toolSuccessCount,
        toolErrorCount,
      });
    }

    const output = loopResult.result;

    return finish(output);
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private async loadConversationMessages(): Promise<{ messages: LLMMessage[]; counts?: {user: number; assistant: number} }> {
    const { sessionId } = this.config;
    if (!sessionId || this.config.parentAgentId) {
      return {messages: []};
    }
    try {
      const root = this.config.sessionStorageDir ?? this.config.workingDir;
      const manager = new SessionManager(root);
      let turns = await manager.getTurns(sessionId);
      let context = await ContextHistory.read(root, sessionId).catch(error => {
        useLogger()?.warn?.(`Could not read conversation summary: ${String(error)}`);
        return {} as Awaited<ReturnType<typeof ContextHistory.read>>;
      });
      const settings = context.settings ?? DEFAULT_CONTEXT_SETTINGS;
      if (!context.proposal && shouldAutoCompact(turns, context.summary, settings)) {
        let pendingProposalId: string | undefined;
        try {
          const eligible = automaticCompactionPrefix(turns);
          const before = replayTokens(eligible, context.summary?.throughSequence ?? 0) +
            (context.summary ? Math.ceil(context.summary.text.length / 4) : 0);
          const minimum = 100;
          const target = Math.min(3200, Math.max(minimum, before * 2));
          const proposal = await ContextHistory.propose(root, sessionId, eligible,
            'Use concise notes. Avoid repeating boilerplate or archived file data.',
            async (items, instructions, previous) => {
              // Preserve completed history verbatim while the new segment has room.
              // Consolidate when full, or when continuing a split oversized turn.
              const prior = previous ? previous.text + '\n\n' : '';
              const append = previous && previous.throughSequence === context.summary?.throughSequence &&
                target - prior.length >= minimum;
              const prefix = append ? prior : '';
              const guidance = `Automatic compaction. Target ${target - prefix.length} characters. ${instructions}` +
                (append ? ' Record only these later events, including relative updates in their original terms.' : '');
              const summarize = this.config.summarizeContext ?? summarizeContext;
              const summary = await summarize(root, sessionId, items, guidance, this.config.runId,
                append ? undefined : previous?.text, delta => { this.totalTokens += delta; });
              if (!summary.trim()) {return summary;}
              return prefix + retainPreFallbackAnswer(summary, items, eligible, previous);
            }, 'automatic');
          pendingProposalId = proposal.proposalId;
          turns = await manager.getTurns(sessionId);
          const after = proposal.afterTokens + (context.summary ? 0 : Math.ceil(CONVERSATION_SUMMARY_HEADER.length / 4));
          const applied = await ContextHistory.decide(root, sessionId, pendingProposalId, after < before, turns);
          pendingProposalId = undefined;
          context = await ContextHistory.read(root, sessionId);
          if (applied) {
            this.config.onEvent?.({
              type: 'status:change', timestamp: new Date().toISOString(), agentId: this.agentId,
              data: { status: 'thinking', message: 'Conversation compacted automatically' },
            });
          }
        } catch (error) {
          useLogger()?.warn?.(`Automatic compaction failed: ${String(error)}`);
          if (pendingProposalId) {
            await ContextHistory.decide(root, sessionId, pendingProposalId, false, []).catch(cleanupError => {
              useLogger()?.warn?.(`Could not discard automatic compaction proposal: ${String(cleanupError)}`);
            });
          }
          turns = await manager.getTurns(sessionId).catch(() => turns);
          context = await ContextHistory.read(root, sessionId).catch(() => context);
        }
      }
      const sorted = [...turns].filter(turn => turn.sequence > (context.summary?.throughSequence ?? 0))
        .sort((a, b) => a.sequence - b.sequence);
      const messages: LLMMessage[] = [];
      if (context.summary) {
        // A generated summary describes past user context. It must not
        // outrank the corrections in the live history that follows.
        messages.push({
          role: 'user',
          metadata: {contextKind: 'conversation-summary'},
          content: CONVERSATION_SUMMARY_HEADER + context.summary.text,
        });
      }

      for (const turn of sorted) {
        if (turn.type === 'user') {
          // CLI and REST persist this request before the run. Identical earlier requests are distinct.
          if (this.config.runId && turn.id === `turn-${this.config.runId}-user`) { continue; }
          const text = conversationTurnText(turn);
          if (text) {
            messages.push({ role: 'user', content: text });
          }
          continue;
        }
        if (turn.type === 'assistant') {
          const text = conversationTurnText(turn);
          if (text) {
            messages.push({ role: 'assistant', content: text });
          }
        }
      }

      const counts = {user: 0, assistant: 0};
      for (const turn of turns) {
        if (turn.status !== 'completed' || (this.config.runId && turn.id === `turn-${this.config.runId}-user`)) { continue; }
        if (turn.type === 'user' || turn.type === 'assistant') { counts[turn.type]++; }
      }
      return {messages, counts};
    } catch {
      return {messages: []};
    }
  }

  /**
   * Spawn a child agent with budget cap, tool filtering, and structured results.
   *
   * Budget cap: childBudget = parentRemainingBudget × request.budgetFraction.
   * If parent has no budget (maxTokens=0), child also runs without budget.
   *
   * Tool filtering: request.allowedTools → childConfig.allowedTools → child's
   * ToolContext.allowedTools, which gates tool registration in createToolRegistry().
   */
  private async spawnChildAgent(request: SpawnAgentRequest, signal: AbortSignal, id: string): Promise<SpawnAgentResult> {
    const startedAt = Date.now();

    // Budget cap: compute child token budget from parent's remaining budget
    const parentBudget = this.config.tokenBudget;
    const parentMaxTokens = parentBudget?.maxTokens ?? 0;
    const parentRemaining = parentMaxTokens > 0 ? Math.max(0, parentMaxTokens - this.totalTokens - this.priorTierTokens) : 0;
    const budgetFraction = request.budgetFraction ?? 0.5;
    const childMaxTokens = parentMaxTokens > 0 ? Math.floor(parentRemaining * budgetFraction) : 0;
    const childTier = request.tier ?? this.config.tier ?? 'medium';
    if (!TIER_ORDER.includes(childTier) || TIER_ORDER.indexOf(childTier) > TIER_ORDER.indexOf(this.config.maxTier ?? 'large')) {
      throw new Error('Requested child model tier exceeds the run limit');
    }

    const childConfig: AgentConfig = {
      ...this.config,
      // A delegated run owns its kernel, handoff and working memory.
      sessionId: this.config.sessionId ? randomUUID() : undefined,
      // Keep streamed child events correlated with the caller's session.
      onEvent: this.config.sessionId && this.config.onEvent
        ? event => this.config.onEvent?.({ ...event, sessionId: this.config.sessionId })
        : this.config.onEvent,
      eagerToolNames: undefined,
      verification: undefined,
      agentId: id,
      parentAgentId: this.agentId,
      maxIterations: Math.min(request.maxIterations ?? this.config.maxIterations, this.config.maxIterations),
      tier: childTier,
      reasoningEffort: request.reasoningEffort ?? this.config.reasoningEffort,
      modelRoutingReason: request.tier ? 'Selected by the parent agent' : 'Inherited from parent',
      workingDir: request.workingDir ?? this.config.workingDir,
      abortSignal: signal,
      allowedTools: (request.allowedTools ?? [...SUB_AGENT_PRESETS[request.preset ?? 'research'].tools])
        .filter(name => !this.config.allowedTools || this.config.allowedTools.includes(name)),
      // Child budget: capped at fraction of parent's remaining budget
      tokenBudget: childMaxTokens > 0
        ? {
          enabled: true,
          maxTokens: childMaxTokens,
          softLimitRatio: parentBudget?.softLimitRatio ?? 0.7,
          hardLimitRatio: parentBudget?.hardLimitRatio ?? 1.0,
          hardStop: parentBudget?.hardStop ?? false,
          forceSynthesisOnHardLimit: parentBudget?.forceSynthesisOnHardLimit ?? true,
        }
        : this.config.tokenBudget,
    };

    const childSDK = this.sdk.extend();
    const childRunner = new SDKAgentRunner(childConfig, childSDK, this.delegationDepth + 1);
    const preset: SubAgentPreset = request.preset ?? 'research';

    try {
      const result = await childRunner.execute(request.requiredArtifacts?.length
        ? request.task + '\n\nRequired changed files: ' + JSON.stringify(request.requiredArtifacts)
        : request.task);
      const checked = evaluateDelegatedOutcome(request, result, childConfig.workingDir);
      return {
        success: checked.success,
        summary: result.summary,
        filesRead: result.filesRead,
        filesModified: result.filesModified,
        filesCreated: result.filesCreated,
        iterations: result.iterations,
        tokensUsed: result.tokensUsed,
        durationMs: Date.now() - startedAt,
        error: checked.error,
        preset,
      };
    } catch (error) {
      return {
        success: false,
        summary: '',
        filesRead: [],
        filesModified: [],
        filesCreated: [],
        iterations: 0,
        tokensUsed: 0,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
        preset,
      };
    }
  }

  private async authorizeToolCall(request: ToolAuthorityRequest) {
    const { name, capability } = request;
    const decision = await authorizeTool({
      ...request, workingDir: this.config.workingDir,
      withinGrantedScope: hasGrantedToolScope(name, capability),
      accessProfile: this.config.toolPolicy?.accessProfile,
      nonHumanPrincipal: this.config.toolPolicy?.nonHumanPrincipal,
      signal: this.abortController.signal,
    }, this.config.toolPolicy?.mode ?? 'auto', {
      classify: async request => {
        const assessment = await assessToolRisk(request, { runId: this.config.runId, sessionId: this.config.sessionId });
        if (assessment && this.config.sessionId) {
          try {
            await ContextHistory.recordUsage(this.config.sessionStorageDir ?? this.config.workingDir, this.config.sessionId, {
              category: 'safety', runId: this.config.runId,
              inputTokens: assessment.inputTokens ?? null, outputTokens: assessment.outputTokens ?? null,
              cachedTokens: assessment.cachedTokens ?? null, costUsd: assessment.costUsd ?? null,
            });
          } catch { /* Usage recording cannot grant authority. */ }
        }
        return assessment;
      },
      isApproved: this.config.toolPolicy?.isApproved,
      isSessionCommandApproved: this.config.toolPolicy?.isSessionCommandApproved,
      isDevCommandApproved: this.config.toolPolicy?.isDevCommandApproved,
      isEditApproved: this.config.toolPolicy?.isEditApproved,
      confirm: this.config.toolPolicy?.confirm,
    });
    try {
      this.config.onEvent?.({
        type: 'status:change', timestamp: new Date().toISOString(), agentId: this.agentId,
        sessionId: this.config.sessionId, runId: this.config.runId, parentAgentId: this.config.parentAgentId,
        data: { status: decision.allowed ? 'executing' : 'waiting', toolName: name, message: decision.reason },
        metadata: { toolPolicy: { allowed: decision.allowed, reason: decision.reason, assessment: decision.assessment },
          ...(decision.assessment ? { usageCategory: 'safety', runId: this.config.runId,
            sessionId: this.config.sessionId, usage: decision.assessment } : {}) },
      });
    } catch { /* Observability cannot grant or deny authority. */ }
    return decision;
  }

  private async runWithModeHandler(task: string, allowedTools?: string[], readOnly = false): Promise<TaskResult> {
    const { getModeHandler } = await import('../modes/mode-handler.js');
    const { createToolRegistry } = await import('../../tools/index.js');

    const toolRegistry = createToolRegistry({
      allowedTools: allowedTools ? new Set(allowedTools) : undefined,
      sessionRootDir: this.config.sessionStorageDir,
      workingDir: this.config.workingDir,
      tenantId: this.config.tenantId,
      projectId: this.config.projectId,
      documentDatabase: this.config.documentDatabase,
      sessionId: this.config.sessionId,
      verbose: false,
      sessionMemory: createSessionMemoryBridge(this.config.sessionStorageDir ?? this.config.workingDir, this.config.sessionId),
    });

    const pack = createCoreToolPack(toolRegistry);
    const permitted = readOnly ? new Set(pack.tools.filter(tool => isToolPermittedByAccessProfile('read-only', {
      name: tool.definition.function.name, capability: tool.capability, readOnly: tool.readOnly ?? false,
    }).allowed).map(tool => tool.definition.function.name)) : undefined;
    toolRegistry.setAuthorizer(async (name, input) => {
      const tool = pack.tools.find(item => item.definition.function.name === name);
      const planDenied = this.config.mode?.mode === 'plan' && !tool?.readOnly &&
        !['report', 'plan_write', 'plan_validate', 'ask_user', 'ask_parent'].includes(name);
      let rbacDenied = false;
      if (this.config.rbac) {
        const required = resolveRequiredToolRbacPermission({
          shortName: name,
          capability: tool?.capability,
          readOnly: tool?.readOnly ?? false,
        });
        if (required) {
          const permissionSet = new Set(this.config.rbac.permissions);
          rbacDenied = !permissionSet.has('*') && !permissionSet.has(required);
        }
      }
      return this.authorizeToolCall({
        name, readOnly: tool?.readOnly ?? false, capability: tool?.capability, input,
        hardDenied: !tool || planDenied || rbacDenied || Boolean(permitted && !permitted.has(name)),
      });
    });

    const handler = await getModeHandler(this.config.mode);
    return handler.execute(task, { ...this.config, allowedTools: permitted ? [...permitted] : allowedTools }, toolRegistry);
  }

  private withMetrics(
    result: TaskResult & { _escalated?: boolean; _escalationReason?: string },
    metrics: TierMetrics,
  ): TierResult {
    return {
      ...result,
      _escalated: result._escalated,
      _escalationReason: result._escalationReason,
      _metrics: metrics,
    };
  }

  private makeEmitContext() {
    const analytics = this.getAnalytics();
    const sessionId = this.config.sessionId;
    const logger = useLogger();

    if (!sessionId) {
      return {
        analytics,
        baselineKey: getKpiBaselineKey('', this.config.workingDir || ''),
        log: (msg: string) => logger?.warn?.(msg),
      };
    }

    const sessionManager = new SessionManager(this.config.sessionStorageDir ?? this.config.workingDir);
    return {
      analytics,
      sessionId,
      persister: {
        getKpiBaseline: async (sid: string) => sessionManager.getKpiBaseline(sid),
        updateKpiBaseline: async (
          sid: string,
          updater: () => {
            version: number;
            updatedAt: string;
            driftRateEma: number;
            evidenceDensityEma: number;
            toolErrorRateEma: number;
            samples: number;
            tokenHistory: number[];
            iterationUtilizationHistory: number[];
            qualityScoreHistory: number[];
          },
        ) => sessionManager.updateKpiBaseline(sid, () => updater()),
      },
      baselineKey: getKpiBaselineKey('', this.config.workingDir || ''),
      log: (msg: string) => logger?.warn?.(msg),
    };
  }

  private async recordTierEscalation(
    from: LLMTier,
    to: LLMTier,
    reason: string,
    iteration: number,
    task: string,
  ): Promise<void> {
    await this.runMetricsEmitter.recordTierEscalation(from, to, reason, iteration, {
      analytics: this.getAnalytics(),
      sessionId: this.config.sessionId,
      agentId: this.agentId,
      task,
      tierEscalatedEvent: AGENT_ANALYTICS_EVENTS.TIER_ESCALATED,
      log: (msg: string) => useLogger()?.warn?.(msg),
    });
  }

  private async emitRunKpis(
    task: string,
    startTier: LLMTier,
    finalTier: LLMTier,
    tiersUsed: number,
    result: TaskResult,
    aggregate: TierMetrics,
  ): Promise<void> {
    const iterationBudget = Math.max(1, this.config.maxIterations || 0);
    const tokenBudget = this.config.tokenBudget?.enabled ? this.config.tokenBudget.maxTokens : undefined;
    const driftDomains = this.deriveDriftDomains(result);
    const qualityGate = this.evaluateQualityGate(result);

    const payload: RunKpiPayload = {
      sessionId: this.config.sessionId,
      agentId: this.agentId,
      task,
      success: result.success,
      error: result.error,
      summaryPreview: (result.summary || '').slice(0, 300),
      iterationsUsed: result.iterations,
      iterationBudget,
      tokenBudget,
      tokenUtilization: tokenBudget && tokenBudget > 0 ? result.tokensUsed / tokenBudget : undefined,
      startTier,
      finalTier,
      durationMs: aggregate.durationMs,
      tokensUsed: result.tokensUsed,
      toolCallsTotal: aggregate.toolCallsTotal,
      toolSuccessCount: aggregate.toolSuccessCount,
      toolErrorCount: aggregate.toolErrorCount,
      todoToolCalls: 0,
      filesReadCount: result.filesRead.length,
      filesModifiedCount: result.filesModified.length,
      filesCreatedCount: result.filesCreated.length,
      driftDomainCount: driftDomains.length,
      driftDomains,
      executionPhase: result.success ? 'complete' : 'failed',
      phaseDurationsMs: {},
      phaseTransitionCount: 0,
      phaseTransitions: [],
      ledger: { failedSteps: aggregate.toolErrorCount, pendingSteps: 0 },
      qualityGate,
      repeatNoEvidenceRate: typeof result.metrics?.['repeatNoEvidenceRate'] === 'number'
        ? Number(result.metrics['repeatNoEvidenceRate'])
        : undefined,
    };

    await this.runMetricsEmitter.emitRunKpis(payload, this.makeEmitContext());
  }

  private getAnalytics() {
    return this.config.analytics ?? useAnalytics() ?? null;
  }

  private failResult(message: string, iterations: number): TaskResult {
    return {
      success: false,
      summary: message,
      filesCreated: [],
      filesModified: [],
      filesRead: [],
      iterations,
      tokensUsed: 0,
      error: message,
      sessionId: this.config.sessionId,
    };
  }

  private deriveDriftDomains(result: TaskResult): string[] {
    const domains = new Set<string>();
    const files = [...result.filesRead, ...result.filesModified, ...result.filesCreated];
    for (const file of files) {
      const normalized = file.replace(/\\/g, '/');
      const rel = normalized.startsWith(this.config.workingDir.replace(/\\/g, '/'))
        ? normalized.slice(this.config.workingDir.length).replace(/^\/+/, '')
        : normalized;
      const first = rel.split('/').find((part) => part.length > 0);
      domains.add(first ?? '.');
    }
    return [...domains];
  }

  private evaluateQualityGate(result: TaskResult): RunKpiPayload['qualityGate'] {
    const check = result.changeVerification;
    if (!check) {return null;}
    if (check.status === 'passed' && result.success) {
      return { status: 'pass', score: 1, reasons: [] };
    }
    if (check.status === 'failed') {
      return { status: 'fail', score: 0, reasons: ['verification_failed'] };
    }
    if (!result.success) {
      return { status: 'fail', score: null, reasons: ['task_not_completed'] };
    }
    return { status: 'partial', score: null, reasons: ['changes_unverified'] };
  }
}
