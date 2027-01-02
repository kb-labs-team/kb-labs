/**
 * POST /sessions/:sessionId/plan/feedback
 *
 * Records user revision feedback under `withPlanLock`, resets plan status to
 * `draft`, triggers a `mode: 'plan'` revision run, rolls back `plan.json` if
 * run startup fails, and returns the NEW post-feedback `revision` (`S-509.4`).
 */

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { PluginError, defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type {
  PlanFeedbackRequest,
  PlanFeedbackResponse,
  RunRequest,
  RunResponse,
  TaskPlan,
} from '../../contracts/index.js';
import { createProjectSessionManager } from '../../core/index.js';
import { planRevision, readPlanSpec, withPlanLock } from '../plan-revision.js';
import { assertHumanOperator } from './operator-gate.js';
import runHandler from './run-handler.js';
import { assertSessionAccess } from './session-access.js';
import { validSessionId } from './session-organization-handler.js';

export const MAX_PLAN_FEEDBACK_CHARS = 10_000;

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

export const planFeedbackHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<PlanFeedbackRequest, unknown, { sessionId?: string }>,
  ): Promise<PlanFeedbackResponse> {
    try {
      assertHumanOperator(ctx);

      const sessionId = validSessionId((input.params as Record<string, string | undefined> | undefined)?.sessionId);
      const body = (input.body ?? {}) as PlanFeedbackRequest;
      const feedback = typeof body.feedback === 'string' ? body.feedback.trim() : '';
      if (!feedback) {
        throw new PluginError('Feedback must not be empty.', 'KB_RUNTIME_INPUT_INVALID', { field: 'feedback' });
      }
      if (feedback.length > MAX_PLAN_FEEDBACK_CHARS) {
        throw new PluginError(
          `Feedback must not exceed ${MAX_PLAN_FEEDBACK_CHARS} characters.`,
          'KB_RUNTIME_INPUT_INVALID',
          { field: 'feedback' },
        );
      }

      const { session, controls } = await assertSessionAccess(ctx, sessionId, {
        capability: 'run',
        allowAutomation: false,
        actionLabel: 'submit feedback on plans for this session',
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

        const spec = await readPlanSpec(sessionManager.getSessionSpecPath(sessionId));
        const currentRevision = planRevision(plan, spec);
        if (!body.revision || body.revision !== currentRevision) {
          throw new PluginError(
            'Plan changed. Reload the current plan before submitting feedback.',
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
        const { approvedAt: _at, approvalComment: _comment, approvalRevision: _rev, ...rest } = plan;
        const revisedPlan: TaskPlan = {
          ...rest,
          status: 'draft',
          revisionFeedback: feedback,
          updatedAt: new Date().toISOString(),
        };
        const nextRevision = planRevision(revisedPlan, spec);
        await writeTextAtomic(planPath, JSON.stringify(revisedPlan, null, 2));

        let runResponse: RunResponse;
        try {
          const revisionPrompt = [
            `Revise the current plan for task: ${plan.task}`,
            '',
            'User feedback on the current plan:',
            feedback,
            '',
            'Update the plan to address every point of feedback while preserving unaffected decisions.',
          ].join('\n');

          const runInput: RestInput<RunRequest> = {
            body: {
              task: revisionPrompt,
              sessionId,
              ...(isWorktreeSession
                ? {}
                : {
                    workingDir: plan.executionOptions?.workspace ? undefined : plan.executionOptions?.workingDir ?? workingDir,
                  }),
              toolPolicy: body.toolPolicy ?? plan.executionOptions?.toolPolicy,
              accessProfileId: controls.accessProfileId,
              backendId: controls.backendId,
              effort: body.effort ?? plan.executionOptions?.effort,
              mode: 'plan',
              tier: body.tier ?? plan.executionOptions?.tier,
              responseMode: body.responseMode,
              enableEscalation: body.enableEscalation,
            },
          };

          runResponse = await (runHandler as unknown as {
            execute: (ctx: PluginContextV3, input: RestInput<RunRequest>) => Promise<RunResponse>;
          }).execute(ctx, runInput);
        } catch (err) {
          // Roll back plan.json if revision run startup failed.
          await writeTextAtomic(planPath, originalRaw).catch(() => undefined);
          throw err;
        }

        return {
          sessionId,
          planId: plan.id,
          runId: runResponse.runId,
          eventsPath: runResponse.eventsPath,
          revision: nextRevision,
        };
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default planFeedbackHandler;
