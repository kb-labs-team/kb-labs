/**
 * POST /sessions/:sessionId/turns/:turnId/edit-rerun
 *
 * Security & atomicity invariants (`S-509.3`):
 * - `assertHumanOperator` + `assertSessionAccess(..., { capability: 'run', allowAutomation: false })`
 * - Checks `RunManager.reserveSession`, `controls.activeRunId`, and `controls.dispatchingId` (`409 KB_ACTIVITY_CONFLICT`)
 * - Pre-validates `attachmentIds` & `contextRefs` BEFORE truncating any turn/summary/binding
 * - Holds the session reservation across truncation and hands ownership straight into
 *   `runHandler.execute` via `withPreReservedSession` (zero unreserved async race window)
 */

import { PluginError, defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { EditRerunTurnRequest, EditRerunTurnResponse, RunRequest, RunResponse } from '../../contracts/index.js';
import { createProjectSessionManager } from '../../core/index.js';
import { ContextHistory } from '../../core/planning/context-history.js';
import { getAgentWorkspace } from '../../workspace/agent-workspace.js';
import { resolveAttachmentCallerScope, validateAttachmentsForCaller } from '../attachment-store.js';
import { RunManager } from '../run-manager.js';
import { SessionControls } from '../session-controls.js';
import { assertHumanOperator } from './operator-gate.js';
import runHandler, { withPreReservedSession } from './run-handler.js';
import { assertSessionAccess } from './session-access.js';
import { validSessionId } from './session-organization-handler.js';
import { resolveContextRefsForRun } from './workspace-mentions-handler.js';

export const editRerunTurnHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<EditRerunTurnRequest, unknown, { sessionId?: string; turnId?: string }>,
  ): Promise<EditRerunTurnResponse> {
    try {
      assertHumanOperator(ctx);

      const params = (input.params ?? {}) as Record<string, string | undefined>;
      const sessionId = validSessionId(params.sessionId);
      const turnId = validSessionId(params.turnId);
      const body = (input.body ?? {}) as EditRerunTurnRequest;

      const editedTask = typeof body.task === 'string' ? body.task.trim() : '';
      const hasAttachments = Array.isArray(body.attachmentIds) && body.attachmentIds.length > 0;
      if (!editedTask && !hasAttachments) {
        throw new PluginError('Provide an updated message or attachment.', 'KB_RUNTIME_INPUT_INVALID', { field: 'task' });
      }

      const { session, controls } = await assertSessionAccess(ctx, sessionId, {
        capability: 'run',
        allowAutomation: false,
        actionLabel: 'edit and rerun turns in this session',
      });

      if (!RunManager.reserveSession(ctx.cwd, sessionId)) {
        throw new PluginError(
          'Cannot edit and rerun while a run is active on this session.',
          'KB_ACTIVITY_CONFLICT',
          undefined,
          'Stop the running turn first, then retry.',
        );
      }

      let truncatedTurns = 0;
      let transferredToRunHandler = false;
      try {
        const activeRunId = RunManager.getActiveRunId(sessionId, ctx.cwd);
        const activeStatus = activeRunId ? RunManager.get(activeRunId)?.status : undefined;
        if (
          activeStatus === 'running'
          || activeStatus === 'stopping'
          || Boolean(controls.dispatchingId)
          || (Boolean(controls.activeRunId) && activeStatus !== 'completed' && activeStatus !== 'failed' && activeStatus !== 'stopped')
        ) {
          throw new PluginError(
            'Cannot edit and rerun while a run is active on this session.',
            'KB_ACTIVITY_CONFLICT',
            undefined,
            'Stop the running turn first, then retry.',
          );
        }

        const sessionManager = createProjectSessionManager(ctx);
        const turns = await sessionManager.getTurns(sessionId);
        const target = turns.find((turn) => turn.id === turnId);
        if (!target) {
          throw new PluginError(`Turn "${turnId}" was not found.`, 'KB_RUNTIME_RESOURCE_NOT_FOUND');
        }
        if (target.type !== 'user') {
          throw new PluginError('Only user turns can be edited and rerun.', 'KB_RUNTIME_INPUT_INVALID', { field: 'turnId' });
        }

        // Preflight attachments & contextRefs BEFORE truncating history or clearing CLI binding.
        if (body.attachmentIds && body.attachmentIds.length > 0) {
          await validateAttachmentsForCaller(
            ctx.cwd,
            body.attachmentIds,
            sessionId,
            resolveAttachmentCallerScope(ctx),
          );
        }
        // Verify isolated worktree availability BEFORE truncating history or clearing CLI binding.
        let effectiveWorkingDir = session.workingDir || ctx.cwd;
        if (session.workspaceOwnerRunId) {
          const ws = await getAgentWorkspace(session.workspaceOwnerRunId, ctx.cwd, sessionId);
          if (!ws?.rootPath) {
            throw new PluginError(
              'This chat’s isolated worktree is unavailable. Restore it or start a new chat.',
              'KB_ACTIVITY_CONFLICT',
              undefined,
              'Restore the isolated worktree or start a new chat.',
            );
          }
          effectiveWorkingDir = ws.rootPath;
        }
        if (body.contextRefs && body.contextRefs.length > 0) {
          await resolveContextRefsForRun(effectiveWorkingDir, body.contextRefs);
        }

        const finalTask = editedTask || 'See attached files.';
        truncatedTurns = await sessionManager.truncateTurnsFromSequence(
          sessionId,
          target.sequence,
          { nextTask: finalTask },
        );
        await ContextHistory.invalidateSummaryFromSequence(ctx.cwd, sessionId, target.sequence);
        // Never reuse a vendor CLI session binding across an edited history branch.
        await SessionControls.saveVendorSessionBinding(ctx.cwd, sessionId, undefined);

        const runInput = withPreReservedSession(
          {
            body: {
              task: finalTask,
              sessionId,
              attachmentIds: body.attachmentIds,
              contextRefs: body.contextRefs,
              toolPolicy: body.toolPolicy,
              tier: body.tier,
              effort: body.effort,
              backendId: body.backendId,
              model: body.model,
              backendEffort: body.backendEffort,
              responseMode: body.responseMode,
              enableEscalation: body.enableEscalation,
              clientId: body.clientId,
            },
          } as RestInput<RunRequest>,
          sessionId,
        );
        transferredToRunHandler = true;
        const runRes = await (runHandler as unknown as {
          execute: (ctx: PluginContextV3, input: RestInput<RunRequest>) => Promise<RunResponse>;
        }).execute(ctx, runInput);

        return {
          sessionId,
          runId: runRes.runId,
          truncatedTurns,
          eventsPath: runRes.eventsPath,
          userTurn: runRes.userTurn,
        };
      } finally {
        if (!transferredToRunHandler) {
          RunManager.releaseSession(ctx.cwd, sessionId);
        }
      }
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default editRerunTurnHandler;
