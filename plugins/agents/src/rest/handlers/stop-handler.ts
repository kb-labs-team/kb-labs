/**
 * POST /run/:runId/stop handler
 *
 * Stops a running agent execution
 */

import { defineHandler, rethrowForRest, useAnalytics, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import type { StopRequest, StopResponse } from '../../contracts/index.js';
import { AGENT_ANALYTICS_EVENTS } from '../../contracts/index.js';
import { RunManager } from '../run-manager.js';
import { resolve } from 'node:path';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<StopRequest>
  ): Promise<StopResponse> {
    try {
      const { runId } = input.params as { runId: string };
      const body = input.body as StopRequest | undefined;
      const reason = body?.reason;

      ctx.platform.logger.info(`[stop-handler] Stop requested for run ${runId}${reason ? `: ${reason}` : ''}`);

      const run = RunManager.get(runId);

      if (!run || (run.projectRoot && resolve(run.projectRoot) !== resolve(ctx.cwd))) {
        return {
          stopped: false,
          runId,
          finalStatus: 'not_found',
        };
      }

      if (run.status === 'completed' || run.status === 'failed' || run.status === 'stopped') {
        return {
          stopped: false,
          runId,
          finalStatus: 'already_completed',
        };
      }

      if (run.status === 'stopping') {
        return { stopped: true, runId, finalStatus: 'stopping' };
      }

      // Signal the agent to stop after its current tool call finishes
      if (!RunManager.requestStop(runId)) {
        return { stopped: false, runId, finalStatus: 'not_found' };
      }

      // The execution handler records the terminal status after in-flight work settles.
      await RunManager.updateStatus(runId, 'stopping');

      // Track stop
      const analytics = useAnalytics();
      await analytics?.track(AGENT_ANALYTICS_EVENTS.RUN_STOPPED, {
        runId,
        durationMs: Date.now() - new Date(run.startedAt).getTime(),
        reason: reason?.slice(0, 200),
      });

      ctx.platform.logger.info(`[stop-handler] Run ${runId} stopped`);

      return {
        stopped: true,
        runId,
        finalStatus: 'stopping',
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
