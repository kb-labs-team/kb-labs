/**
 * POST /sessions/:sessionId/plan/execute
 * Execute approved session plan via standard run-handler pipeline.
 */

import { defineHandler, rethrowForRest, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import { PlanDocumentService, createProjectSessionManager } from '../../core/index.js';
import type {
  ExecuteSessionPlanRequest,
  ExecuteSessionPlanResponse,
  RunRequest,
  RunResponse,
  TaskPlan,
  TaskSpec,
} from '../../contracts/index.js';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import runHandler from './run-handler.js';
import { agentSessionNotFound } from './session-errors.js';
import { approvedExecutionTask, readPlanSpec, withPlanLock } from '../plan-revision.js';
import { assertHumanOperator } from './operator-gate.js';

interface ExecutePlanRouteParams {
  sessionId?: string;
}

async function loadPlan(planPath: string): Promise<TaskPlan> {
  const content = await fs.readFile(planPath, 'utf-8');
  return JSON.parse(content) as TaskPlan;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<ExecuteSessionPlanRequest, unknown, ExecutePlanRouteParams>
  ): Promise<ExecuteSessionPlanResponse> {
    try {
      assertHumanOperator(ctx);
      const params = input.params as Record<string, string> | undefined;
      const sessionId = params?.sessionId;
      const body = (input.body ?? {}) as ExecuteSessionPlanRequest;

      if (!sessionId) {
        throw new Error('Session ID is required');
      }

      const baseManager = createProjectSessionManager(ctx);
      const session = await baseManager.loadSession(sessionId);
      if (!session) {
        throw agentSessionNotFound(sessionId);
      }

      const workingDir = session.workingDir || ctx.cwd;
      const sessionManager = createProjectSessionManager(ctx, workingDir);
      const planPath = sessionManager.getSessionPlanPath(sessionId);

      return await withPlanLock(planPath, async () => {
      let plan: TaskPlan;
      try {
        plan = await loadPlan(planPath);
      } catch {
        throw new Error(`Plan not found for session ${sessionId}`);
      }

      // Load spec if available — provides exact diffs for the execution agent
      const spec = await readPlanSpec(sessionManager.getSessionSpecPath(sessionId)) as TaskSpec | undefined;

      const executionTask = approvedExecutionTask(plan, body.revision, spec);
      const selectedWorkspace = body.workspace ?? plan.executionOptions?.workspace;
      if (plan.executionOptions?.workspace && selectedWorkspace?.sourceRef &&
          selectedWorkspace.sourceRef !== plan.executionOptions.workspace.sourceRef) {
        throw new Error('Workspace base changed. Revise and approve the plan for the selected workspace.');
      }
      const workspace = plan.executionOptions?.workspace ?? selectedWorkspace;

      const { SessionControls } = await import('../session-controls.js');
      const controls = await SessionControls.read(ctx.cwd, sessionId);
      const runInput: RestInput<unknown, RunRequest> = {
        body: {
          task: executionTask,
          sessionId,
          workingDir: workspace ? undefined : plan.executionOptions?.workingDir ?? workingDir,
          workspace,
          toolPolicy: body.toolPolicy ?? plan.executionOptions?.toolPolicy,
          accessProfileId: controls.accessProfileId,
          backendId: controls.backendId,
          effort: body.effort ?? plan.executionOptions?.effort,
          mode: 'execute',
          tier: body.tier ?? plan.executionOptions?.tier,
          responseMode: body.responseMode,
          verbose: body.verbose,
          enableEscalation: body.enableEscalation,
        },
      };

      const runResponse = await (runHandler as unknown as {
        execute: (ctx: PluginContextV3, input: RestInput<unknown, RunRequest>) => Promise<RunResponse>;
      }).execute(ctx, runInput);

      const inProgressPlan: TaskPlan = {
        ...plan,
        status: 'in_progress',
        updatedAt: new Date().toISOString(),
      };
      await fs.writeFile(planPath, JSON.stringify(inProgressPlan, null, 2), 'utf-8');

      const documentService = new PlanDocumentService(workingDir);
      const markdownPath = session.workspaceOwnerRunId
        ? join(dirname(planPath), 'plan.md')
        : documentService.getPlanPath(plan);
      await documentService.appendExecutionLog(
        markdownPath,
        `- ${new Date().toISOString()}: Execution started (runId: ${runResponse.runId}).`
      );

      return {
        sessionId,
        planId: plan.id,
        runId: runResponse.runId,
        eventsPath: runResponse.eventsPath,
        status: runResponse.status,
        startedAt: runResponse.startedAt,
      };
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
