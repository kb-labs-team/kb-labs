/**
 * GET /sessions - List all sessions
 */

import { defineHandler, rethrowForRest, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import type { ListSessionsRequest, ListSessionsResponse } from '../../contracts/index.js';
import { describeSession } from '../session-organization.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<ListSessionsRequest>
  ): Promise<ListSessionsResponse> {
    try {
      const query = input.query as ListSessionsRequest | undefined;
      const sessionManager = createProjectSessionManager(ctx);

      // List all sessions (optionally filtered by status)
      const result = await sessionManager.listSessions({
        status: query?.status,
      });
      const sessions = await Promise.all(result.sessions.map(session => describeSession(ctx.cwd, session)));
      sessions.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActivityAt.localeCompare(a.lastActivityAt));
      const offset = query?.offset ?? 0;
      const limit = query?.limit ?? 50;

      return {
        sessions: sessions.slice(offset, offset + limit),
        total: result.total,
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
