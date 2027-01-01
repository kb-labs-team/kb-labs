import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../session-controls.js';
import { describeSession } from '../session-organization.js';
import { agentSessionNotFound } from './session-errors.js';
import { validSessionId } from './session-organization-handler.js';
import { assertAgentCapability, assertHumanOperator, resolveCallerUserId } from './operator-gate.js';

/**
 * POST /sessions/:sessionId/handoff (`S-482.2`, `S-482.5`).
 *
 * Creates a NEW linked interactive `origin: 'studio'` session under human
 * authority referencing `parentSessionId`, leaving the original automation
 * session, `AutomationGrant`, and audit trail completely immutable.
 */
export const handoffSessionHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    try {
      assertHumanOperator(ctx);
      assertAgentCapability(ctx, 'run');
      const parentId = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
      const sessionManager = createProjectSessionManager(ctx);
      const parent = await sessionManager.getSessionInfo(parentId);
      if (!parent) {
        throw agentSessionNotFound(parentId);
      }

      const describedParent = await describeSession(ctx.cwd, parent);
      const label = describedParent.name || describedParent.task || parentId;
      const body = (input.body ?? {}) as { task?: string };
      const initialTask = typeof body.task === 'string' && body.task.trim()
        ? body.task.trim()
        : `Follow-up from ${describedParent.origin?.kind ?? 'automation'}: ${label}`;

      const child = await sessionManager.createSession({
        mode: 'execute',
        task: initialTask,
        agentId: 'orchestrator',
        name: `Follow-up: ${label}`.slice(0, 120),
      });

      const ownerUserId = resolveCallerUserId(ctx);

      await SessionControls.saveProvenance(ctx.cwd, child.id, {
        ownerUserId,
        origin: { kind: 'studio', refId: parentId, label },
        parentSessionId: parentId,
      });
      await SessionControls.linkChildSession(ctx.cwd, parentId, child.id);

      const describedChild = await describeSession(ctx.cwd, child);
      return {
        session: describedChild,
        parentSessionId: parentId,
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default handoffSessionHandler;
