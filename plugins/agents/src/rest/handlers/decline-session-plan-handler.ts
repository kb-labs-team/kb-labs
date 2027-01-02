import { promises as fs } from 'node:fs';
import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import type { TaskPlan } from '../../contracts/index.js';
import { planRevision, readPlanSpec, withPlanLock } from '../plan-revision.js';
import { validSessionId } from './session-organization-handler.js';
import { assertHumanOperator } from './operator-gate.js';
import { agentSessionNotFound } from './session-errors.js';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    const sessionId = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
    const session = await createProjectSessionManager(ctx).loadSession(sessionId);
    if (!session) { throw agentSessionNotFound(sessionId); }
    const manager = createProjectSessionManager(ctx, session.workingDir || ctx.cwd);
    const path = manager.getSessionPlanPath(sessionId);
    return withPlanLock(path, async () => {
      const plan = JSON.parse(await fs.readFile(path, 'utf8')) as TaskPlan;
      const spec = await readPlanSpec(manager.getSessionSpecPath(sessionId));
      const revision = planRevision(plan, spec);
      const body = input.body as { revision?: string } | undefined;
      if (body?.revision !== revision || plan.status === 'in_progress' || plan.status === 'completed') {
        throw new Error('Plan changed or already executed. Reload the current plan.');
      }
      const { approvedAt: _at, approvalComment: _comment, approvalRevision: _approval, ...rest } = plan;
      const declined: TaskPlan = { ...rest, status: 'draft', updatedAt: new Date().toISOString() };
      await fs.writeFile(path, JSON.stringify(declined, null, 2), 'utf8');
      return { plan: declined, revision };
    });
  },
});
