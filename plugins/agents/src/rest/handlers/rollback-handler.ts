/**
 * POST /sessions/:sessionId/rollback — Rollback file changes.
 * Body: { runId?: string; changeIds?: string[]; skipConflicts?: boolean }
 */

import { defineHandler, rethrowForRest, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { ChangeStore } from '../../history/index.js';
import { restoreChanges, type RollbackConflict } from '../../history/rollback.js';
import { agentSessionNotFound } from './session-errors.js';
import { assertAgentCapability, assertHumanOperator } from './operator-gate.js';

interface RollbackRequest {
  runId?: string;
  changeIds?: string[];
  skipConflicts?: boolean;
}

interface RollbackResponse {
  rolledBack: number;
  skipped: number;
  conflicts: RollbackConflict[];
  success: boolean;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<RollbackRequest>): Promise<RollbackResponse> {
    try {
      assertHumanOperator(ctx);
      assertAgentCapability(ctx, 'run');
      assertAgentCapability(ctx, 'fs-write');
      const params = input.params as Record<string, string> | undefined;
      const sessionId = params?.sessionId;
      if (!sessionId) {throw new Error('Session ID is required');}

      const body = (input.body ?? {}) as RollbackRequest;

      const sessionManager = createProjectSessionManager(ctx);
      const session = await sessionManager.loadSession(sessionId);
      if (!session) {
        throw agentSessionNotFound(sessionId);
      }

      const workingDir = session.workingDir || ctx.cwd;
      const store = new ChangeStore(workingDir);

      const fullHistory = await store.listSession(sessionId);
      let selectedIds: Set<string> | undefined;
      if (body.runId) {
        selectedIds = new Set(fullHistory.filter(change => change.runId === body.runId).map(change => change.id));
      } else if (body.changeIds?.length) {
        selectedIds = new Set(body.changeIds);
      }

      const { rolledBack, conflicts } = await restoreChanges(workingDir, fullHistory, {
        selectedIds,
        skipConflicts: body.skipConflicts === true,
      });
      const skipped = conflicts.length;

      ctx.platform.logger.info(
        `[rollback-handler] Session ${sessionId}: rolled back ${rolledBack}, skipped ${skipped}`,
      );

      return { rolledBack, skipped, conflicts, success: skipped === 0 };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
