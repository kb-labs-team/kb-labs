/**
 * POST /run/:runId/correct handler
 *
 * Injects user correction into running agent(s)
 */

import { defineHandler, rethrowForRest, useAnalytics, type RestInput, type PluginContextV3 } from '@kb-labs/sdk';
import type { CorrectionRequest, CorrectionResponse } from '../../contracts/index.js';
import { AGENT_ANALYTICS_EVENTS } from '../../contracts/index.js';
import { publishSession } from '../session-transport.js';
import { RunManager } from '../run-manager.js';
import { resolve } from 'node:path';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<CorrectionRequest>
  ): Promise<CorrectionResponse> {
    try {
      const { runId } = input.params as { runId: string };
      const body = input.body as CorrectionRequest | undefined;

      if (!body?.message) {
        throw new Error('Correction message is required');
      }

      ctx.platform.logger.info(`[correct-handler] Correction for run ${runId}: ${body.message.slice(0, 50)}...`);

      const run = RunManager.get(runId);

      if (!run || (run.projectRoot && resolve(run.projectRoot) !== resolve(ctx.cwd))) {
        return {
          correctionId: '',
          routedTo: [],
          reason: `Run ${runId} not found`,
          applied: false,
        };
      }

      if (run.status !== 'running') {
        return {
          correctionId: '',
          routedTo: [],
          reason: `Run ${runId} is not running (status: ${run.status})`,
          applied: false,
        };
      }

      if (body.targetAgentId && body.targetAgentId !== run.agent?.agentId) {
        return { correctionId: '', routedTo: [], reason: 'Target agent is unavailable', applied: false };
      }

      // Application is acknowledged when the runner consumes the correction.
      const correctionId = `corr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const routed = RunManager.routeCorrection(runId, correctionId, body.message, payload => {
        if (run.sessionId) { void publishSession(ctx, run.sessionId, payload); }
      });
      const result: CorrectionResponse = {
        correctionId: routed ? correctionId : '',
        routedTo: routed && run.agent ? [run.agent.agentId] : [],
        reason: routed ? 'Routed to the running agent' : 'No live agent is available',
        applied: false,
      };

      // Track correction
      const analytics = useAnalytics();
      if (!routed) { await analytics?.track(
        AGENT_ANALYTICS_EVENTS.CORRECTION_REJECTED,
        {
          runId,
          correctionId: result.correctionId,
          routedTo: result.routedTo,
          messageLength: body.message.length,
          targetAgentId: body.targetAgentId,
        }
      ); }

      ctx.platform.logger.info(
        `[correct-handler] Correction ${result.correctionId} routed to: ${result.routedTo.join(', ')}`
      );

      return result;
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
