/**
 * agent:run command - unified agent interface
 *
 * Uses event-driven UI rendering instead of simple loaders.
 */

import { DEFAULT_RUN_SETTINGS, openRunTools, type RunTools } from '../../run-tools.js';
import { defineCommand, useActivity, useAnalytics, useConfig, type CommandResult, type PluginCommandContextV3 } from '@kb-labs/sdk';
import {
  SessionManager,
  PlanDocumentService,
  SpecModeHandler,
  bootstrapAgentSDK,
  createProjectSessionManager,
} from '../../core/index.js';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { IncrementalTraceWriter, resolveTraceDir } from '../../tracing/index.js';
import type { AgentConfig, ModeConfig, AgentMode, AgentEvent, AgentsPluginConfig } from '../../contracts/index.js';
import type { TaskPlan } from '../../contracts/index.js';
import { promises as fs } from 'node:fs';
import { createAgentActivityPublisher } from '../../activity/agent-activity.js';
import { selectInitialTier } from '../../model-routing.js';
import { validateEffort } from '../../rest/model-capabilities.js';
import { approvePlan, approvedExecutionTask, isApprovedRevision, readPlanSpec } from '../../rest/plan-revision.js';
import { SessionControls } from '../../rest/session-controls.js';
import { isSecuredMode, resolveCallerUserId } from '../../rest/handlers/operator-gate.js';
import { assertCliBackendPermitted, getBackendCapabilities, isAgentBackendId } from '../../backends/index.js';
import { materializeAgentWorkspace } from '../../workspace/agent-workspace.js';
import type { TaskSpec } from '../../contracts/index.js';
import { createEventRenderer, createMinimalRenderer, createDetailedRenderer, createDebugRenderer } from '../ui/index.js';

// Register SDKAgentRunner as the RunnerFactory (idempotent — runs once per process)
bootstrapAgentSDK();

type RunInput = {
  task: string;
  workingDir?: string;
  maxIterations?: number;
  temperature?: number;
  verbose?: boolean;
  quiet?: boolean;
  detailed?: boolean;
  sessionId?: string;
  tier?: 'auto' | 'small' | 'medium' | 'large';
  'verify-go'?: string;
  'verify-node'?: string;
  'reasoning-effort'?: 'default' | 'low' | 'medium' | 'high';
  escalate?: boolean;
  mode?: AgentMode;
  'tool-policy'?: 'ask' | 'auto' | 'full';
  complexity?: 'simple' | 'medium' | 'complex';
  files?: string[];
  trace?: string;
  approve?: boolean;
  execute?: boolean;
  spec?: boolean;
  'dry-run'?: boolean;
  debug?: boolean;
  /** Abort execution after this many seconds (0 or undefined = no timeout). */
  timeout?: number;
  /** Override token budget (e.g. 300000 for heavy tasks). Overrides config value. */
  budget?: number;
  /** Execution backend: native, codex, or claude. */
  backend?: string;
  /** Execute task inside an isolated Git worktree. */
  worktree?: boolean;
  /** Optional Git ref to base an isolated worktree on. */
  'source-ref'?: string;
  /** Output structured JSON instead of human-readable output. */
  json?: boolean;
  argv?: string[];
};

type RunResult = CommandResult<unknown>;

function parseBooleanFlag(value: unknown, defaultValue: boolean): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) {return true;}
    if (['false', '0', 'no', 'n', 'off'].includes(normalized)) {return false;}
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  return defaultValue;
}

export default defineCommand({
  id: 'agent:run',
  description: 'Execute a task with autonomous agent (orchestrator + child agents)',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: RunInput): Promise<RunResult> {
      // V3: Flags may come wrapped in input.flags or passed directly
      const flags = ('flags' in input && typeof (input as { flags?: unknown }).flags === 'object' && (input as { flags?: unknown }).flags !== null)
        ? (input as { flags: RunInput }).flags
        : input;

      let { task, mode = 'execute' } = flags;
      const {
        workingDir = ctx.cwd || process.cwd(),
        maxIterations = DEFAULT_RUN_SETTINGS.maxIterations,
        temperature = DEFAULT_RUN_SETTINGS.temperature,
        verbose: verboseRaw = true,
        quiet: quietRaw = false,
        detailed: detailedRaw = false,
        sessionId,
        tier: requestedTier = 'auto',
        'reasoning-effort': requestedEffort = 'default',
        'tool-policy': toolPolicy = DEFAULT_RUN_SETTINGS.toolPolicy,
        complexity,
        files,
        trace,
        approve: approveRaw = false,
        execute: executeRaw = false,
        spec: specRaw = false,
        'dry-run': dryRunRaw = false,
        debug: debugRaw = false,
        timeout: timeoutSeconds,
        budget: budgetOverride,
        backend: requestedBackend,
        worktree: worktreeRaw = false,
        'source-ref': sourceRef,
        json: jsonOutput = false,
      } = flags;

      if (requestedBackend !== undefined && !isAgentBackendId(requestedBackend)) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: `Invalid execution backend "${requestedBackend}".`,
            hint: 'Use --backend native (or codex/claude where supported).',
          },
        };
      }
      if (requestedBackend && requestedBackend !== 'native') {
        if (requestedBackend === 'codex' && mode !== 'plan' && toolPolicy === 'auto') {
          return {
            ok: false,
            error: {
              code: 'KB_AUTH_FORBIDDEN',
              message: 'CLI backend "codex" does not support headless "auto" tool policy because interactive approval is unavailable.',
              hint: 'Run Codex Auto in Studio or use --backend native.',
            },
          };
        }
        try {
          assertCliBackendPermitted(getBackendCapabilities(requestedBackend), {
            securedMode: isSecuredMode(ctx),
            mode,
            toolPolicyMode: toolPolicy,
            accessProfileId: 'all',
          });
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'KB_AUTH_FORBIDDEN',
              message: error instanceof Error ? error.message : 'Requested backend is not permitted in this mode.',
            },
          };
        }
        return {
          ok: false,
          error: {
            code: 'KB_BACKEND_UNSUPPORTED_IN_CLI',
            message: `CLI agent:run currently executes with the native runner; backend "${requestedBackend}" is not yet wired for CLI execution.`,
            hint: 'Run with --backend native or start a Studio chat with this runner.',
          },
        };
      }

      const useWorktree = parseBooleanFlag(worktreeRaw, false) || Boolean(sourceRef);
      if (useWorktree && sessionId) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: 'Choose --worktree when starting a new session.',
            hint: 'Omit --session-id when using --worktree or --source-ref.',
          },
        };
      }
      if (useWorktree && !ctx.api?.workspace) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_UNAVAILABLE',
            message: 'Isolated Git worktree API is unavailable in this CLI environment.',
            hint: 'Run without --worktree or execute inside a workspace-enabled host.',
          },
        };
      }

      if (!['auto', 'small', 'medium', 'large'].includes(requestedTier) || !['default', 'low', 'medium', 'high'].includes(requestedEffort)) {
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Invalid model tier or reasoning effort.',
          hint: 'Use --tier auto|small|medium|large and --reasoning-effort default|low|medium|high.' } };
      }
      const { tier, reason: modelRoutingReason } = selectInitialTier(requestedTier);
      try {
        await validateEffort(tier, requestedEffort);
      } catch (error) {
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID',
          message: error instanceof Error ? error.message : 'Reasoning effort is unavailable.',
          hint: 'Choose a supported effort or omit --reasoning-effort.' } };
      }
      const reasoningEffort = requestedEffort === 'default' ? undefined : requestedEffort;

      const verbose = parseBooleanFlag(verboseRaw, true);
      const quiet = parseBooleanFlag(quietRaw, false);
      const detailed = parseBooleanFlag(detailedRaw, false);
      const approve = parseBooleanFlag(approveRaw, false);
      const executeAfterPlan = parseBooleanFlag(executeRaw, false);
      const spec = parseBooleanFlag(specRaw, false);
      const dryRun = parseBooleanFlag(dryRunRaw, false);
      const debug = parseBooleanFlag(debugRaw, false);

      // Build an AbortController when --timeout is specified.
      // The signal is passed into AgentConfig so the runner can honour it.
      const timeoutSecs = typeof timeoutSeconds === 'number' && timeoutSeconds > 0
        ? timeoutSeconds
        : undefined;

      const deadlineMs = timeoutSecs === undefined ? undefined : Date.now() + timeoutSecs * 1000;
      const abortController = timeoutSecs !== undefined ? new AbortController() : undefined;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

      if (abortController && timeoutSecs !== undefined) {
        timeoutHandle = setTimeout(() => {
          abortController.abort(
            new Error(`Agent execution timed out after ${timeoutSecs}s (--timeout=${timeoutSecs})`)
          );
        }, timeoutSecs * 1000);
        // Unref so the timer never prevents the Node.js process from exiting naturally
        // when the agent finishes before the deadline.
        timeoutHandle.unref?.();
      }

      // Helper: always clear the timer once execution finishes (success or error).
      const clearTimeout_ = () => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
      };

      if (!task && executeAfterPlan && sessionId && !approve) {
        const manager = ctx ? createProjectSessionManager(ctx as unknown as PluginContextV3, workingDir) : new SessionManager(workingDir);
        const plan = JSON.parse(await fs.readFile(manager.getSessionPlanPath(sessionId), 'utf8')) as TaskPlan;
        const spec = await readPlanSpec(manager.getSessionSpecPath(sessionId)) as TaskSpec | undefined;
        approvedExecutionTask(plan, plan.approvalRevision, spec);
        task = plan.task;
        mode = 'execute';
      }

      // Guard CLI --approve against delegated non-human callers (e.g., API tokens invoked via MCP, S-413.3).
      if (approve) {
        const caller = (ctx as unknown as { caller?: { source?: string; principalType?: string } }).caller;
        const { requireHumanOperator } = await import('../../rest/handlers/operator-gate.js');
        const operatorDenial = requireHumanOperator(ctx);
        const delegatedCaller =
          caller?.source === 'api-token' ||
          caller?.source === 'platform-app' ||
          caller?.source === 'host-runner' ||
          caller?.principalType === 'machine' ||
          caller?.principalType === 'app';
        if (operatorDenial || delegatedCaller) {
          clearTimeout_();
          return operatorDenial ?? {
            ok: false,
            error: {
              code: 'KB_AUTH_FORBIDDEN',
              message: 'Delegated API tokens and machine callers cannot approve agent plans via CLI --approve.',
              hint: 'Approve plans from a signed-in human session in Studio or local CLI.',
            },
          };
        }
      }

      // Allow --approve without --task when --session-id is provided (approve existing plan)
      if (!task) {
        if (approve && sessionId) {
          const resolvedDir = (workingDir as string) || ctx.cwd || process.cwd();
          const sessionManager = ctx ? createProjectSessionManager(ctx as unknown as PluginContextV3, resolvedDir) : new SessionManager(resolvedDir);
          const planPath = sessionManager.getSessionPlanPath(sessionId as string);
          try {
            const raw = await fs.readFile(planPath, 'utf-8');
            const plan: TaskPlan = JSON.parse(raw);
            if (plan.status !== 'draft' && plan.status !== 'spec_ready') {
              ctx.ui?.warn?.(`Plan is not in draft state (current: ${plan.status}). Nothing to approve.`);
              clearTimeout_();
              return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: `Plan is not in draft state (current: ${plan.status}).`, hint: 'Use `kb agent run --session-id <id> --task "<task>"` to create a new draft plan.' } };
            }
            const spec = await readPlanSpec(sessionManager.getSessionSpecPath(sessionId as string));
            const approvedPlan = approvePlan(plan, spec, 'Approved via CLI --approve');
            const approvedAt = approvedPlan.approvedAt!;
            await fs.writeFile(planPath, JSON.stringify(approvedPlan, null, 2), 'utf-8');
            const planDocumentService = new PlanDocumentService(workingDir as string || ctx.cwd || process.cwd());
            const planDocPath = planDocumentService.getPlanPath(plan);
            await planDocumentService.appendExecutionLog(planDocPath, `- ${approvedAt}: Plan approved via CLI (--approve).`).catch(() => {});
            ctx.ui?.success?.(`Plan approved: ${approvedPlan.id} (session: ${sessionId})`);
            ctx.ui?.info?.(`Ready to execute: kb agent run --session-id=${sessionId}`);
            clearTimeout_();
            if (executeAfterPlan) {
              task = approvedPlan.task;
              mode = 'execute';
            } else {
              return { sessionId: sessionId as string };
            }
          } catch {
            if (!jsonOutput) {

            }
            clearTimeout_();
            return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: `No approved plan was found for session ${sessionId}.`, hint: 'Create a plan with `kb agent run --session-id <id> --task "<task>"`.' } };
          }
        }

        if (!task) {
          clearTimeout_();
          return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'The --task flag is required.', hint: 'Rerun `kb agent run --task "<task>"` with the task to execute.' } };
        }
      }

      const verifyGoSpec = flags['verify-go'];
      const nodeCheck = flags['verify-node'];
      if (nodeCheck !== undefined && (verifyGoSpec !== undefined || mode !== 'execute' ||
          typeof nodeCheck !== 'string' || !nodeCheck.trim())) {
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID',
          message: 'Select one verification profile in execute mode.',
          hint: 'Use --mode=execute --verify-node=check.cjs,lib.cjs.' } };
      }
      if (verifyGoSpec !== undefined && (mode !== 'execute' || typeof verifyGoSpec !== 'string' || !verifyGoSpec.trim())) {
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID',
          message: 'Go verification requires execute mode and a package selection.',
          hint: 'Use --mode=execute --verify-go=tools/app:./internal/api.' } };
      }

      // Build mode config
      let modeConfig: ModeConfig | undefined;
      if (mode !== 'execute') {
        modeConfig = { mode } as ModeConfig;

        // Add mode-specific context
        if (mode === 'plan') {
          modeConfig.context = { mode: 'plan', task, complexity };
        } else if (mode === 'edit') {
          modeConfig.context = { mode: 'edit', task, targetFiles: files || [], dryRun };
        } else if (mode === 'debug') {
          modeConfig.context = { mode: 'debug', task, traceFile: trace, relevantFiles: files || [] };
        }
      }

      // Select event renderer based on verbosity flags
      let eventRenderer;
      if (jsonOutput) {
        eventRenderer = () => {}; // Suppress all human output for JSON mode
      } else if (quiet) {
        eventRenderer = createMinimalRenderer();
      } else if (debug) {
        eventRenderer = createDebugRenderer();
      } else if (detailed) {
        eventRenderer = createDetailedRenderer();
      } else {
        eventRenderer = createEventRenderer({
          verbose,
          showToolOutput: true,
          showLLMContent: false,
        });
      }

      let runTools: RunTools | undefined;
      let activityPublisher: ReturnType<typeof createAgentActivityPublisher> | undefined;
      try {
        const startedAt = Date.now();
        const runId = `run-${startedAt}-${Math.random().toString(36).slice(2, 7)}`;
        const activity = useActivity();
        activityPublisher = createAgentActivityPublisher(activity, runId);
        const sessionManager = ctx ? createProjectSessionManager(ctx as unknown as PluginContextV3, workingDir) : new SessionManager(workingDir);
        const isolatedWorkspace = useWorktree && ctx.api?.workspace
          ? await materializeAgentWorkspace(ctx.api.workspace, workingDir, runId, sourceRef)
          : undefined;
        const executionWorkingDir = isolatedWorkspace?.rootPath ?? workingDir;
        let effectiveSessionId = sessionId as string | undefined;

        // Ensure session exists for consistent history/memory behavior in CLI path.
        if (!effectiveSessionId) {
          const createdSession = await sessionManager.createSession({
            mode,
            task,
            agentId: 'cli-agent',
            workspaceOwnerRunId: isolatedWorkspace?.ownerRunId,
          });
          effectiveSessionId = createdSession.id;
          await SessionControls.saveProvenance(workingDir, effectiveSessionId, {
            ownerUserId: resolveCallerUserId(ctx),
            origin: { kind: 'cli' },
          });
        } else {
          const existing = await sessionManager.loadSession(effectiveSessionId);
          if (!existing) {
            const createdSession = await sessionManager.createSession({
              mode,
              task,
              agentId: 'cli-agent',
              sessionId: effectiveSessionId,
              workspaceOwnerRunId: isolatedWorkspace?.ownerRunId,
            });
            effectiveSessionId = createdSession.id;
            await SessionControls.saveProvenance(workingDir, effectiveSessionId, {
              ownerUserId: resolveCallerUserId(ctx),
              origin: { kind: 'cli' },
            });
          }
        }

        let executionTask = task;
        let claimedPlanPath: string | undefined;
        if (mode === 'execute' && sessionId) {
          const planPath = sessionManager.getSessionPlanPath(effectiveSessionId);
          let plan: TaskPlan | undefined;
          try { plan = JSON.parse(await fs.readFile(planPath, 'utf8')) as TaskPlan; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
          if (plan) {
            const spec = await readPlanSpec(sessionManager.getSessionSpecPath(effectiveSessionId)) as TaskSpec | undefined;
            executionTask = approvedExecutionTask(plan, plan.approvalRevision, spec);
            claimedPlanPath = planPath;
            await fs.writeFile(planPath, JSON.stringify({ ...plan, status: 'in_progress', updatedAt: new Date().toISOString() }, null, 2), 'utf8');
          }
        }
        // Persist user turn first so timeline ordering is deterministic.
        await sessionManager.createUserTurn(effectiveSessionId, executionTask, runId);

        runTools = await openRunTools(ctx, { workingDir: executionWorkingDir, task, sessionId: effectiveSessionId, runId });
        const toolRegistry = runTools.registry;
        const agentsConfig = await useConfig<AgentsPluginConfig>();
        const effectiveBudget = typeof budgetOverride === 'number' && budgetOverride > 0
          ? { ...(agentsConfig?.tokenBudget ?? {}), enabled: true, maxTokens: budgetOverride }
          : agentsConfig?.tokenBudget;
        const analytics = useAnalytics() ?? null;
        const tracer = new IncrementalTraceWriter(runId, {}, resolveTraceDir(workingDir));

        // Spec-only fast path: skip plan mode, generate spec from existing approved plan
        if (spec && effectiveSessionId && sessionId) {
          const planPath = sessionManager.getSessionPlanPath(effectiveSessionId);
          try {
            const planData = JSON.parse(await fs.readFile(planPath, 'utf-8')) as TaskPlan;
            const currentSpec = await readPlanSpec(sessionManager.getSessionSpecPath(effectiveSessionId));
            if (isApprovedRevision(planData, planData.approvalRevision, currentSpec)) {
              ctx.ui?.info?.(`Found approved plan: ${planData.id} (${planData.phases.length} phases). Generating spec directly...`);
              let pendingSessionWrite: Promise<void> = Promise.resolve();
              const specEventCallback = (event: AgentEvent) => {
                activityPublisher?.event(event);
                tracer.record(event);
                eventRenderer(event);
                pendingSessionWrite = pendingSessionWrite
                  .then(async () => {
                    await sessionManager.addEvent(effectiveSessionId!, {
                      ...event,
                      sessionId: effectiveSessionId,
                      runId,
                      metadata: {
                        ...(event as unknown as Record<string, unknown>)['metadata'] as Record<string, unknown> | undefined,
                        sessionId: effectiveSessionId,
                        runId,
                        workingDir,
                      },
                    } as unknown as AgentEvent);
                  })
                  .catch((error) => {
                    const message = error instanceof Error ? error.message : String(error);
                    console.warn(`[agent:run] Failed to persist spec event: ${message}`);
                  });
              };
              const specConfig: AgentConfig = {
                workingDir: executionWorkingDir,
                tenantId: ctx.tenantId,
                projectId: ctx.projectId,
                documentDatabase: ctx.platform?.documentDatabase,
                maxIterations: 40,
                temperature: 0.1,
                sessionId: effectiveSessionId,
                tier,
                reasoningEffort,
                analytics,
                tokenBudget: effectiveBudget,
                onEvent: specEventCallback,
                abortSignal: abortController?.signal,
              };
              const specHandler = new SpecModeHandler();
              await activityPublisher?.start(effectiveSessionId);
              const specResult = await specHandler.execute(planData, specConfig, toolRegistry);
              await activityPublisher?.finish(specResult.success);
              await pendingSessionWrite;
              await tracer.finalize();
              const detailedTrace = tracer.getEntries() as unknown as Array<Record<string, unknown>>;
              if (detailedTrace.length > 0) {
                await sessionManager.storeTraceArtifacts(effectiveSessionId, runId, detailedTrace);
              }
              if (specResult.success) {
                ctx.ui?.success?.(`Spec generated: ${specResult.spec?.id} (${specResult.spec?.sections.length || 0} sections, ${specResult.spec?.sections.reduce((s, sec) => s + sec.changes.length, 0) || 0} changes)`);
              } else {
                ctx.ui?.warn?.(`Spec generation failed: ${specResult.summary}`);
              }
              const specSucceeded = specResult.success;
              clearTimeout_();
              return specSucceeded
                ? {
                    sessionId: effectiveSessionId,
                  success: specSucceeded,
                  summary: specResult.summary,
                  filesCreated: specResult.filesCreated,
                  filesModified: specResult.filesModified,
                  filesRead: specResult.filesRead,
                  iterations: specResult.iterations,
                  tokensUsed: specResult.tokensUsed,
                }
                : { ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: specResult.summary || 'Agent specification generation failed.', hint: 'Review the agent run output, then rerun `kb agent run --task "<task>"`.' } };
            }
          } catch {
            // No plan.json or unreadable — fall through to normal flow
          }
        }

        // Track pending session writes so we can flush before exit
        let pendingSessionWrite: Promise<void> = Promise.resolve();
        let persistedEventCount = 0;

        // Create composite event callback that writes to tracer, renders UI, AND persists to session
        const compositeEventCallback = (event: AgentEvent) => {
          activityPublisher?.event(event);
          // Write to tracer
          tracer.record(event);
          // Render UI
          eventRenderer(event);
          // Persist to session for conversation history
          pendingSessionWrite = pendingSessionWrite
            .then(async () => {
              await sessionManager.addEvent(effectiveSessionId!, {
                ...event,
                sessionId: effectiveSessionId,
                runId,
              } as unknown as AgentEvent);
              persistedEventCount += 1;
            })
            .catch((error) => {
              const message = error instanceof Error ? error.message : String(error);
              console.warn(`[agent:run] Failed to persist event: ${message}`);
            });
        };

        // Create agent config with event callback
        const config: AgentConfig = {
          runId,
          workingDir: executionWorkingDir,
          tenantId: ctx.tenantId,
          projectId: ctx.projectId,
          documentDatabase: ctx.platform?.documentDatabase,
          maxIterations,
          temperature,
          sessionId: effectiveSessionId,
          tier,
          modelRoutingReason,
          reasoningEffort,
          analytics,
          tokenBudget: effectiveBudget,
          verification: nodeCheck ? {
            selection: nodeCheck,
            open: async (root, selection, signal) => {
              const { openNodeVerification } = await import('../../core/tools/node-verification.js');
              return openNodeVerification(root, selection, signal);
            },
          } : verifyGoSpec ? {
            selection: verifyGoSpec,
            open: async (root, selection, signal) => {
              const { openGoVerification } = await import('../../core/tools/go-verification.js');
              return openGoVerification(root, selection, signal);
            },
          } : undefined,
          deadlineMs,
          toolPolicy: runTools.policy(toolPolicy, activity, () => activityPublisher!.getRootId(), (interaction, pending) => {
              compositeEventCallback({
                type: 'tool:confirmation', runId, sessionId: effectiveSessionId,
                timestamp: new Date().toISOString(), data: { interaction, pending },
              });
              if (pending && !jsonOutput && !quiet) {
                ctx.ui?.info?.(`${interaction.prompt} Answer in Studio → Activity within 60 seconds.`);
              }
          }),
          mode: modeConfig,
          onEvent: compositeEventCallback,
          debug,
          abortSignal: abortController?.signal,
        };

        // Announce the active timeout so the user knows about the deadline.
        if (timeoutSecs !== undefined && !quiet) {
          ctx.ui?.info?.(`⏱  Timeout active: agent will abort after ${timeoutSecs}s (--timeout=${timeoutSecs})`);
        }

        // Create and execute agent via SDK
        const runner = runTools.createRunner(config);
        await activityPublisher.start(effectiveSessionId);
        let result = await runner.execute(executionTask);
        clearTimeout_();
        // SDK cancellation may resolve with an ordinary result instead of rejecting.
        if (abortController?.signal.aborted) {
          result = { ...result, success: false, summary: abortController.signal.reason instanceof Error
            ? abortController.signal.reason.message : `Agent execution timed out after ${timeoutSecs}s` };
        }
        if (claimedPlanPath) {
          const claimed = JSON.parse(await fs.readFile(claimedPlanPath, 'utf8')) as TaskPlan;
          await fs.writeFile(claimedPlanPath, JSON.stringify({
            ...claimed, status: result.success ? 'completed' : 'failed', updatedAt: new Date().toISOString(),
          }, null, 2), 'utf8');
        }

        // Flush pending session writes (ensures agent:end is persisted before exit)
        await pendingSessionWrite;

        // Some modes can complete without emitting event stream.
        // Persist synthetic assistant turn events so history stays complete.
        if (persistedEventCount === 0 && result.summary?.trim()) {
          const now = new Date().toISOString();
          const agentId = `agent-${runId}`;
          const baseMetadata = { sessionId: effectiveSessionId, runId, workingDir };
          // The mode reported a result without any observed provider requests.
          const saveLifecycle = async (event: AgentEvent) => {
            tracer.record(event);
            await sessionManager.addEvent(effectiveSessionId, event);
          };
          await saveLifecycle({
            type: 'agent:start',
            timestamp: new Date(startedAt).toISOString(),
            sessionId: effectiveSessionId,
            agentId,
            runId,
            data: { task, tier, maxIterations, toolCount: 0 },
            metadata: baseMetadata,
          } as AgentEvent);
          await saveLifecycle({
            type: 'agent:end',
            timestamp: now,
            sessionId: effectiveSessionId,
            agentId,
            runId,
            data: {
              success: result.success,
              summary: result.summary,
              ...(result.changeVerification ? { changeVerification: result.changeVerification } : {}),
              iterations: result.iterations,
              tokensUsed: result.tokensUsed,
              durationMs: Date.now() - startedAt,
              filesCreated: result.filesCreated,
              filesModified: result.filesModified,
              stopReason: typeof result.metrics?.stopReasonCode === 'string'
                ? result.metrics.stopReasonCode : result.success ? 'report_complete' : 'unknown',
            },
            metadata: baseMetadata,
          } as AgentEvent);
        }

        const detailedTrace = tracer.getEntries() as unknown as Array<Record<string, unknown>>;
        if (detailedTrace.length > 0) {
          await sessionManager.storeTraceArtifacts(effectiveSessionId, runId, detailedTrace);
        }

        // Attach file change summaries to turn for UI rollback/approve panel
        if (result.fileChanges && result.fileChanges.length > 0) {
          await sessionManager.attachFileChangesToTurn(effectiveSessionId, runId, result.fileChanges,
            result.success && workingDir === ctx.cwd);
        }

        // Auto-approve generated plan in plan mode (--mode=plan --approve)
        if (approve) {
          if (mode !== 'plan') {
            ctx.ui?.warn?.('--approve is currently supported only with --mode=plan');
          } else if (!result.plan) {
            ctx.ui?.warn?.('No plan produced by plan mode, nothing to approve');
          } else {
            const sessionPlanPath = sessionManager.getSessionPlanPath(effectiveSessionId);
            const currentSpec = await readPlanSpec(sessionManager.getSessionSpecPath(effectiveSessionId));
            const approvedPlan = approvePlan(result.plan, currentSpec, 'Approved via CLI --approve');
            const approvedAt = approvedPlan.approvedAt!;
            await fs.writeFile(sessionPlanPath, JSON.stringify(approvedPlan, null, 2), 'utf-8');

            const planDocumentService = new PlanDocumentService(workingDir);
            const planDocPath = planDocumentService.getPlanPath(result.plan);
            await planDocumentService.appendExecutionLog(
              planDocPath,
              `- ${approvedAt}: Plan approved via CLI (--approve).`
            );

            ctx.ui?.success?.(`Plan approved: ${approvedPlan.id}`);



            // A generated specification changes the approved content.
            if (spec && approvedPlan) {
              ctx.ui?.info?.('Generating detailed specification from approved plan...');
              const specHandler = new SpecModeHandler();
              const specResult = await specHandler.execute(approvedPlan, config, toolRegistry);

              if (specResult.success) {
                ctx.ui?.success?.(`Spec generated: ${specResult.spec?.id} (${specResult.spec?.sections.length || 0} sections)`);
              } else {
                ctx.ui?.warn?.(`Spec generation failed: ${specResult.summary}`);
              }
            }


            if (executeAfterPlan && spec) {
              ctx.ui?.warn?.("Review and approve the generated specification before execution.");
            } else if (executeAfterPlan) {
              // --execute: immediately run the approved plan in execute mode
              ctx.ui?.info?.('Executing approved plan...');
              const executeConfig: AgentConfig = {
                ...config,
                mode: { mode: 'execute' },
              };
              const executeRunner = runTools.createRunner(executeConfig);
              const approvedTask = approvedExecutionTask(approvedPlan, approvedPlan.approvalRevision, currentSpec as TaskSpec | undefined);
              await fs.writeFile(sessionPlanPath, JSON.stringify({ ...approvedPlan, status: 'in_progress' }, null, 2), 'utf-8');
              result = await executeRunner.execute(approvedTask);
              await fs.writeFile(sessionPlanPath, JSON.stringify({
                ...approvedPlan, status: result.success ? 'completed' : 'failed', updatedAt: new Date().toISOString(),
              }, null, 2), 'utf-8');
            } else {
              ctx.ui?.info?.(`Execute: kb agent run --session-id=${effectiveSessionId}`);
            }
          }
        }

        // Finalize tracer: generate index with memory stats, cleanup old traces
        await tracer.finalize();

        // Event renderer already showed the result via agent:end event
        // Just return the structured result

        abortController?.signal.throwIfAborted();
        await activityPublisher.finish(result.success);
        const runSucceeded = result.success;
        const structuredResult = runSucceeded
          ? {
            sessionId: effectiveSessionId, runId,
            success: runSucceeded,
            summary: result.summary,
            ...(result.changeVerification ? { changeVerification: result.changeVerification } : {}),
            filesCreated: result.filesCreated,
            filesModified: result.filesModified,
            filesRead: result.filesRead,
            iterations: result.iterations,
            tokensUsed: result.tokensUsed,
            hasPlan: mode === 'plan' && !!result.plan,
          }
          : { ok: false as const, error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: result.summary || 'Agent execution failed.', hint: 'Check agent logs with `kb agent logs --session-id <id>`, then rerun `kb agent run --task "<task>"`.' } };

        if (jsonOutput) {
          return structuredResult;
        }

        return structuredResult;
      } catch (error) {
        await activityPublisher?.finish(false);
        clearTimeout_();
        // Surface a clear message when the timeout fired.
        if (abortController?.signal.aborted) {
          const reason = abortController.signal.reason instanceof Error
            ? abortController.signal.reason.message
            : `Agent execution timed out after ${timeoutSecs}s`;
          if (!jsonOutput) {

          }
          return { ok: false, error: { code: 'KB_RUNTIME_TIMEOUT', message: reason, hint: 'Check agent logs with `kb agent logs --session-id <id>`, then rerun `kb agent run --task "<task>"`.' } };
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (!jsonOutput) {

        }
        return { ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: errorMessage, hint: 'Check agent logs with `kb agent logs --session-id <id>`, then rerun `kb agent run --task "<task>"`.' } };
      } finally {
        await runTools?.dispose();
      }
    },
  },
});
