/**
 * POST /sessions/:sessionId/plan/approve-and-execute
 *
 * Atomically approves and starts execution of the current plan revision under
 * a single `withPlanLock`, with rollback if `runHandler.execute` fails (`S-509.4`).
 */

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { PluginError, defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type {
  ApproveAndExecutePlanRequest,
  ApproveAndExecutePlanResponse,
  RunRequest,
  RunResponse,
  TaskPlan,
  TaskSpec,
} from '../../contracts/index.js';
import { PlanDocumentService, createProjectSessionManager } from '../../core/index.js';
import { approvePlan, approvedExecutionTask, planRevision, readPlanSpec, withPlanLock } from '../plan-revision.js';
import { assertHumanOperator } from './operator-gate.js';
import runHandler from './run-handler.js';
import { assertSessionAccess } from './session-access.js';
import { validSessionId } from './session-organization-handler.js';

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export const approveAndExecutePlanHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<ApproveAndExecutePlanRequest, unknown, { sessionId?: string }>,
  ): Promise<ApproveAndExecutePlanResponse> {
    try {
      assertHumanOperator(ctx);

      const sessionId = validSessionId((input.params as Record<string, string | undefined> | undefined)?.sessionId);
      const body = (input.body ?? {}) as ApproveAndExecutePlanRequest;

      const { session, controls } = await assertSessionAccess(ctx, sessionId, {
        capability: 'run',
        allowAutomation: false,
        actionLabel: 'approve and execute plans for this session',
      });

      const workingDir = session.workingDir || ctx.cwd;
      const sessionManager = createProjectSessionManager(ctx, workingDir);
      const planPath = sessionManager.getSessionPlanPath(sessionId);

      return await withPlanLock(planPath, async () => {
        let originalRaw: string;
        let plan: TaskPlan;
        try {
          originalRaw = await fs.readFile(planPath, 'utf-8');
          const parsed = JSON.parse(originalRaw) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Plan file is empty');
          }
          plan = parsed as TaskPlan;
        } catch {
          throw new PluginError(`Plan not found for session ${sessionId}.`, 'KB_RUNTIME_RESOURCE_NOT_FOUND');
        }

        const spec = (await readPlanSpec(sessionManager.getSessionSpecPath(sessionId))) as TaskSpec | undefined;
        const revision = planRevision(plan, spec);
        if (!body.revision || body.revision !== revision) {
          throw new PluginError(
            'Plan changed. Reload the current plan before approving.',
            'KB_ACTIVITY_CONFLICT',
            undefined,
            'Reload the plan and retry.',
          );
        }
        if (plan.status === 'in_progress' || plan.status === 'completed') {
          throw new PluginError(
            'This plan has already been executed.',
            'KB_ACTIVITY_CONFLICT',
            undefined,
            'Start a new plan if further changes are needed.',
          );
        }

        const isWorktreeSession = Boolean(session.workspaceOwnerRunId);
        const approvedPlan = approvePlan(plan, spec, body.comment?.trim() || 'Approved & executed');
        const approvedAt = approvedPlan.approvedAt!;
        const executionTask = approvedExecutionTask(approvedPlan, revision, spec);

        if (!isWorktreeSession) {
          const selectedWorkspace = body.workspace ?? approvedPlan.executionOptions?.workspace;
          if (
            approvedPlan.executionOptions?.workspace
            && selectedWorkspace?.sourceRef
            && selectedWorkspace.sourceRef !== approvedPlan.executionOptions.workspace.sourceRef
          ) {
            throw new PluginError(
              'Workspace base changed. Revise and approve the plan for the selected workspace.',
              'KB_ACTIVITY_CONFLICT',
              undefined,
              'Reload the plan and approve for the current workspace.',
            );
          }
        }

        await writeTextAtomic(planPath, JSON.stringify(approvedPlan, null, 2));

        let runResponse: RunResponse;
        try {
          const runInput: RestInput<RunRequest> = {
            body: {
              task: executionTask,
              sessionId,
              ...(isWorktreeSession
                ? {}
                : {
                    workingDir: (body.workspace ?? approvedPlan.executionOptions?.workspace)
                      ? undefined
                      : approvedPlan.executionOptions?.workingDir ?? workingDir,
                    workspace: approvedPlan.executionOptions?.workspace ?? body.workspace,
                  }),
              toolPolicy: body.toolPolicy ?? approvedPlan.executionOptions?.toolPolicy,
              accessProfileId: controls.accessProfileId,
              backendId: controls.backendId,
              effort: body.effort ?? approvedPlan.executionOptions?.effort,
              mode: 'execute',
              tier: body.tier ?? approvedPlan.executionOptions?.tier,
              responseMode: body.responseMode,
              verbose: body.verbose,
              enableEscalation: body.enableEscalation,
            },
          };

          runResponse = await (runHandler as unknown as {
            execute: (ctx: PluginContextV3, input: RestInput<RunRequest>) => Promise<RunResponse>;
          }).execute(ctx, runInput);
        } catch (err) {
          // Roll back plan.json if run startup failed.
          await writeTextAtomic(planPath, originalRaw).catch(() => undefined);
          throw err;
        }

        const inProgressPlan: TaskPlan = {
          ...approvedPlan,
          status: 'in_progress',
          updatedAt: new Date().toISOString(),
        };
        await writeTextAtomic(planPath, JSON.stringify(inProgressPlan, null, 2));

        const documentService = new PlanDocumentService(workingDir);
        const markdownPath = session.workspaceOwnerRunId
          ? join(dirname(planPath), 'plan.md')
          : documentService.getPlanPath(approvedPlan);
        await documentService.appendExecutionLog(
          markdownPath,
          `- ${new Date().toISOString()}: Approved & execution started (runId: ${runResponse.runId}).`,
        ).catch(() => undefined);

        return {
          sessionId,
          planId: approvedPlan.id,
          runId: runResponse.runId,
          eventsPath: runResponse.eventsPath,
          revision,
          approvedAt,
        };
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default approveAndExecutePlanHandler;
