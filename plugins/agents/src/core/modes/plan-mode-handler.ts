/**
 * Plan mode handler - lightweight "Claude Code style" planning flow.
 *
 * Core behavior:
 * - Reuse regular Agent loop (research + tool use).
 * - Restrict tool access to read-only/discovery/reporting tools.
 * - Ask agent to output a markdown plan (free-form, human-oriented).
 * - Persist plan as session plan.json + canonical markdown document.
 */

import type {
  AgentConfig,
  AgentEvent,
  KernelState,
  TaskPlan,
  TaskResult,
  PlanContext,
} from '../../contracts/index.js';
import type { ToolContext } from '../../tools/types.js';
import type { ToolRegistry } from '../../tools/index.js';
import { createToolRegistry } from '../../tools/index.js';
import type { ModeHandler } from './mode-handler';
import { AgentSDK, type IAgentRunner } from '../../sdk/index.js';
import { createDefaultResponseRequirementsSelector } from '../../runtime/index.js';
import { createCoreToolPack } from '../tools/index.js';
import { SessionManager } from '../planning/session-manager';
import { PlanArtifactWriter } from './plan-artifact-writer.js';
import { TaskMiddleware } from '../middleware/builtin/task-middleware';
import { createPlanRuntimeProfile } from './plan-profile.js';
import { promises as fs } from 'node:fs';
import { createSessionMemoryBridge } from '../core/session-memory-bridge.js';

class SharedTokenBudget {
  private consumed = 0;

  constructor(private readonly total: number) {}

  get remaining(): number {
    return Math.max(0, this.total - this.consumed);
  }

  get used(): number {
    return Math.max(0, this.consumed);
  }

  allocate(requested: number, minimum = 3000): number {
    const requestedSafe = Number.isFinite(requested) ? Math.max(minimum, Math.floor(requested)) : minimum;
    if (this.remaining <= 0) {return 0;}
    return Math.min(this.remaining, requestedSafe);
  }

  consume(tokensUsed: number): void {
    if (!Number.isFinite(tokensUsed) || tokensUsed <= 0) {return;}
    this.consumed += Math.floor(tokensUsed);
  }
}


export class PlanModeHandler implements ModeHandler {
  async execute(
    task: string,
    config: AgentConfig,
    toolRegistry: ToolRegistry,
  ): Promise<TaskResult> {
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const sessionManager = new SessionManager(config.sessionStorageDir ?? config.workingDir);
    const sessionId = config.sessionId || `session-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const planContext = config.mode?.context as PlanContext | undefined;
    const complexity = planContext?.complexity || 'medium';
    const existingPlanPath = sessionManager.getSessionPlanPath(sessionId);
    const existingPlan = config.sessionId ? await this.loadPlan(existingPlanPath) : null;
    const planReview: NonNullable<ToolContext['planReview']> = {};
    const planProfile = createPlanRuntimeProfile({
      reviewedDraft: () => planReview.draft?.passed ? planReview.draft.markdown : undefined,
      task,
      complexity,
      existingPlan,
    });
    const allowedPlanTools = new Set(planProfile.toolPolicy?.allowedToolNames?.filter(
      name => !config.allowedTools || config.allowedTools.includes(name),
    ));
    const enableDelegation = allowedPlanTools.has('task_submit');
    const complexityDefault = complexity === 'simple' ? 20 : complexity === 'complex' ? 40 : 30;
    const effectiveMaxIterations = Math.min(config.maxIterations, Math.max(10, complexityDefault));
    const totalPlanBudget = Math.max(
      10_000,
      Math.floor(config.tokenBudget?.maxTokens ?? 1_000_000),
    );
    const sharedBudget = new SharedTokenBudget(totalPlanBudget);
    const planTaskPrompt = this.buildPlanPrompt(task, existingPlan?.markdown);
    const budgetSnapshot = () => this.buildBudgetSnapshot(sharedBudget, totalPlanBudget);

    this.emit(config, {
      type: 'status:change',
      timestamp: new Date().toISOString(),
      sessionId,
      data: {
        status: 'planning',
        message: 'Plan mode enabled: read-only exploration + markdown plan drafting',
        ...budgetSnapshot(),
      },
    });
    this.emit(config, {
      type: 'progress:update',
      timestamp: new Date().toISOString(),
      sessionId,
      data: {
        phase: 'plan',
        progress: 10,
        message: existingPlan ? 'Revising existing plan draft' : 'Generating new plan draft',
        ...budgetSnapshot(),
      },
    });

    try {
      // Research has no task manager and cannot replace the writer's session draft.
      const planTaskMw = enableDelegation ? new TaskMiddleware({ maxConcurrent: 5 }) : undefined;
      const responseRequirementsSelector = createDefaultResponseRequirementsSelector();
      planTaskMw?.setSpawnFn(async (request) => {
        const researchRegistry = createToolRegistry({
          ...toolRegistry.getContext(),
          currentTask: request.task,
          allowedTools: new Set([...allowedPlanTools].filter(name => name !== 'plan_write' && name !== 'plan_validate')),
          sessionMemory: createSessionMemoryBridge(
            config.sessionStorageDir ?? request.workingDir ?? config.workingDir,
            config.sessionId,
          ),
          responseRequirementsResolver: async ({ task, kernel }: {
            task?: string;
            answer: string;
            kernel: KernelState | null;
          }) =>
            responseRequirementsSelector.select({
              state: kernel,
              messages: [],
              task: task ?? request.task,
            }),
          // no taskManager → task tools not registered → no recursion
        });
        const researchRunner = this.createSubRunner(
          {
            ...config,
            mode: undefined,
            eagerToolNames: undefined,
            allowedTools: Array.from(researchRegistry.getContext().allowedTools ?? []),
            maxIterations: request.maxIterations ?? Math.min(15, Math.max(5, Math.floor(effectiveMaxIterations * 0.25))),
            workingDir: request.workingDir ?? config.workingDir,
            tokenBudget: {
              ...config.tokenBudget,
              enabled: true,
              maxTokens: sharedBudget.allocate(Math.floor(sharedBudget.remaining * 0.30), 4000),
              softLimitRatio: 0.75,
              hardLimitRatio: 0.95,
              hardStop: true,
              forceSynthesisOnHardLimit: true,
              allowIterationBudgetExtension: false,
            },
            onEvent: config.onEvent,
          },
          researchRegistry,
        );
        const startedAt = Date.now();
        const result = await researchRunner.execute(request.task);
        sharedBudget.consume(result.tokensUsed);
        return {
          success: result.success,
          summary: result.summary,
          filesRead: result.filesRead,
          filesModified: result.filesModified,
          filesCreated: result.filesCreated,
          iterations: result.iterations,
          tokensUsed: result.tokensUsed,
          durationMs: Date.now() - startedAt,
          error: result.error,
          preset: request.preset ?? 'research' as const,
        };
      });

      const planWriterRegistry = createToolRegistry({
        ...toolRegistry.getContext(),
        currentTask: task,
        allowedTools: allowedPlanTools,
        taskManager: planTaskMw,
        planReview,
        sessionMemory: createSessionMemoryBridge(config.sessionStorageDir ?? config.workingDir, sessionId),
        responseRequirementsResolver: async ({ task: activeTask, kernel }: {
          task?: string;
          answer: string;
          kernel: KernelState | null;
        }) =>
          responseRequirementsSelector.select({
            state: kernel,
            messages: [],
            task: activeTask ?? task,
          }),
      });

      const budgetAwarePrompt = `${planTaskPrompt}\nCURRENT TOKEN BUDGET: ${sharedBudget.remaining}/${totalPlanBudget} tokens remaining. Be concise, avoid redundant exploration, and prioritize executable plan output.`;
      const planRunner = this.createSubRunner(
        {
          ...config,
          sessionId,
          mode: undefined,
          eagerToolNames: ['plan_write', 'plan_validate'],
          allowedTools: Array.from(allowedPlanTools),
          maxIterations: effectiveMaxIterations,
          tokenBudget: {
            ...config.tokenBudget,
            enabled: true,
            maxTokens: sharedBudget.allocate(Math.max(8_000, Math.floor(sharedBudget.remaining * 0.9)), 8000),
            softLimitRatio: config.tokenBudget?.softLimitRatio ?? 0.40,
            hardLimitRatio: config.tokenBudget?.hardLimitRatio ?? 0.95,
            hardStop: config.tokenBudget?.hardStop ?? true,
            forceSynthesisOnHardLimit: config.tokenBudget?.forceSynthesisOnHardLimit ?? true,
            restrictBroadExplorationAtSoftLimit:
              config.tokenBudget?.restrictBroadExplorationAtSoftLimit ?? true,
            allowIterationBudgetExtension: false,
          },
          onEvent: config.onEvent,
        },
        planWriterRegistry,
        planProfile,
      );

      const planningResult = await planRunner.execute(budgetAwarePrompt);
      sharedBudget.consume(planningResult.tokensUsed);
      const plan = planningResult.plan;
      if (!planningResult.success || !plan || plan.status === 'failed' ||
          !planReview.draft?.passed || plan.markdown?.trim() !== planReview.draft.markdown.trim()) {
        const summary = 'Plan incomplete. Save and validate the current draft before requesting approval.';
        this.emit(config, {
          type: 'status:change', timestamp: new Date().toISOString(), sessionId,
          data: { status: 'error', message: summary, ...budgetSnapshot() },
        });
        return {
          success: false, summary, filesCreated: [], filesModified: [],
          filesRead: planningResult.filesRead, iterations: planningResult.iterations,
          tokensUsed: planningResult.tokensUsed, sessionId,
        };
      }

      // A newly generated plan always requires a fresh approval.
      plan.status = 'draft';
      plan.updatedAt = new Date().toISOString();
      delete plan.approvedAt;
      delete plan.approvalRevision;
      delete plan.approvalComment;
      const { planPath, documentPath } = await new PlanArtifactWriter(config.workingDir, sessionManager).write(sessionId, plan);
      const phaseCount = plan.phases.length;
      const stepCount = plan.phases.reduce((sum, phase) => sum + phase.steps.length, 0);
      this.emit(config, {
        type: 'status:change',
        timestamp: new Date().toISOString(),
        sessionId,
        data: {
          status: 'waiting',
          message: 'Plan ready. Waiting for user approval before execution.',
          ...budgetSnapshot(),
        },
      });
      this.emit(config, {
        type: 'progress:update',
        timestamp: new Date().toISOString(),
        sessionId,
        data: {
          phase: 'plan',
          progress: 100,
          message: 'Plan mode complete',
          ...budgetSnapshot(),
        },
      });

      return {
        success: true,
        summary: `Plan draft ready (${phaseCount} phases, ${stepCount} steps). Awaiting approval.`,
        filesCreated: [planPath, documentPath],
        filesModified: [],
        filesRead: planningResult.filesRead,
        iterations: planningResult.iterations,
        tokensUsed: planningResult.tokensUsed,
        sessionId,
        plan,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit(config, {
        type: 'status:change',
        timestamp: new Date().toISOString(),
        sessionId,
        data: {
          status: 'error',
          message,
        },
      });
      this.emit(config, {
        type: 'agent:end',
        timestamp: new Date().toISOString(),
        sessionId,
        startedAt,
        data: {
          success: false,
          summary: 'Plan mode failed',
          iterations: 1,
          tokensUsed: 0,
          durationMs: Date.now() - startMs,
          filesCreated: [],
          filesModified: [],
          stopReason: 'error',
        },
      });
      throw error;
    }
  }

  private async loadPlan(planPath: string): Promise<TaskPlan | null> {
    try {
      const raw = await fs.readFile(planPath, 'utf-8');
      return JSON.parse(raw) as TaskPlan;
    } catch {
      return null;
    }
  }

  private buildPlanPrompt(task: string, existingMarkdown?: string): string {
    return [
      'Prepare an implementation plan for review in the language of the request. Leave source files unchanged.',
      'Read the relevant instructions, entry points and tests. Verify commands against this project. Mark unknowns explicitly.',
      'Save a draft with plan_write once you have concrete findings. Update it when new findings change the proposal.',
      'Use a Markdown title and sections ## Task, ## Steps, ## Risks, ## Verification and ## Approval.',
      'Number the steps. Identify the affected paths, explain the change and state how to check the outcome. Put commands in backticks.',
      'Call plan_validate without arguments to review the saved draft. Revise with plan_write if needed and validate again.',
      'On success send a short handoff with report. The reviewed Markdown is attached automatically for user approval.',
      existingMarkdown ? 'Revise the following draft in place.\n' + existingMarkdown : '',
      'User request\n' + task,
    ].filter(Boolean).join('\n\n');
  }

  private createSubRunner(config: AgentConfig, toolRegistry: ToolRegistry, planProfile?: ReturnType<typeof createPlanRuntimeProfile>): IAgentRunner {
    return new AgentSDK()
      // The nested runner executes the plan writer with this isolated SDK.
      .registerRuntimeProfile({ ...(planProfile ?? createPlanRuntimeProfile()), mode: 'autonomous' })
      .register(createCoreToolPack(toolRegistry))
      .createRunner(config);
  }

  private buildBudgetSnapshot(sharedBudget: SharedTokenBudget, totalBudget: number): {
    budgetUsedTokens: number;
    budgetRemainingTokens: number;
    budgetTotalTokens: number;
  } {
    return {
      budgetUsedTokens: sharedBudget.used,
      budgetRemainingTokens: sharedBudget.remaining,
      budgetTotalTokens: totalBudget,
    };
  }

  private emit(config: AgentConfig, event: AgentEvent): void {
    if (!config.onEvent) {return;}
    config.onEvent({
      ...event,
      agentId: config.agentId,
      parentAgentId: config.parentAgentId,
    });
  }
}
