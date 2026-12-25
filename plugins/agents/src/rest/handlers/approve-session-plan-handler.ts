/**
 * POST /sessions/:sessionId/plan/approve
 * Mark current session plan as approved.
 */

import { defineHandler, rethrowForRest, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import type { ApproveSessionPlanRequest, ApproveSessionPlanResponse, TaskPlan } from '../../contracts/index.js';
import { promises as fs } from 'node:fs';
import { agentSessionNotFound } from './session-errors.js';
import { approvePlan, planRevision, readPlanSpec, withPlanLock } from '../plan-revision.js';
import { assertHumanOperator } from './operator-gate.js';

interface ApprovePlanRouteParams {
  sessionId?: string;
}

async function loadPlan(planPath: string): Promise<TaskPlan> {
  const content = await fs.readFile(planPath, 'utf-8');
  return JSON.parse(content) as TaskPlan;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<ApproveSessionPlanRequest, unknown, ApprovePlanRouteParams>
  ): Promise<ApproveSessionPlanResponse> {
    try {
      assertHumanOperator(ctx);
      const params = input.params as Record<string, string> | undefined;
      const sessionId = params?.sessionId;
      const body = (input.body ?? {}) as ApproveSessionPlanRequest;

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

      const spec = await readPlanSpec(sessionManager.getSessionSpecPath(sessionId));
      const revision = planRevision(plan, spec);
      if (!body.revision || body.revision !== revision) {
        throw new Error('Plan changed. Reload the current plan before approving.');
      }
      if (plan.status === 'in_progress' || plan.status === 'completed') {
        throw new Error('This plan has already been executed.');
      }
      const approvedPlan = approvePlan(plan, spec, body.comment?.trim() || 'Approved via API');
      const approvedAt = approvedPlan.approvedAt!;

      await fs.writeFile(planPath, JSON.stringify(approvedPlan, null, 2), 'utf-8');

      ctx.platform.logger.info(`[approve-session-plan] Session ${sessionId}: plan approved`);

      return {
        sessionId,
        plan: approvedPlan,
        approvedAt,
        revision,
      };
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
