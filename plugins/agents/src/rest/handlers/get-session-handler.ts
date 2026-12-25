/**
 * GET /sessions/:sessionId - Get session details
 */

import { defineHandler, rethrowForRest, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import {
  createProjectManagedProcessStore,
  type ManagedProcessSummary,
} from '../../core/managed-processes.js';
import type { GetSessionResponse } from '../../contracts/index.js';
import { agentSessionNotFound } from './session-errors.js';
import { describeSession } from '../session-organization.js';
import { validSessionId } from './session-organization-handler.js';

interface GetSessionRequest {
  sessionId?: string;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<GetSessionRequest>
  ): Promise<GetSessionResponse & { managedProcesses?: ManagedProcessSummary }> {
    try {
      const params = input.params as Record<string, string> | undefined;
      const sessionId = params?.sessionId;

      if (!sessionId) {
        throw new Error('Session ID is required');
      }

      const id = validSessionId(sessionId);
      const sessionManager = createProjectSessionManager(ctx);
      const session = await sessionManager.getSessionInfo(id);

      if (!session) {
        throw agentSessionNotFound(sessionId);
      }

      const processStore = createProjectManagedProcessStore(ctx, session.workingDir || ctx.cwd);
      const managedProcesses = await processStore.getProcessSummary(id);
      const described = await describeSession(ctx.cwd, session);
      if (managedProcesses.total > 0 || managedProcesses.hasActiveSleepLease) {
        return { session: described, managedProcesses };
      }
      return { session: described };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
