import { OpsError } from '../../contracts/errors.js';
import { getStatus } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, trackOpsEvent, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.diagnose',
  description: 'List active infrastructure anomalies with evidence and suggested next investigation tools',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const summary = await getStatus(ctx, {
          hostId: overrides.hostId,
          fresh: Boolean(input.flags['fresh']),
          overrides,
        });
        await trackOpsEvent(ctx, 'ops.diagnose.checked', {
          overall: summary.overall,
          anomalyCount: summary.anomalies.length,
          fresh: Boolean(input.flags['fresh']),
        });
        return {
          exitCode: 0,
          result: {
            overall: summary.overall,
            freshnessSec: summary.freshnessSec,
            sourceStatus: summary.sourceStatus,
            anomalies: summary.anomalies,
          },
        };
      } catch (err) {
        await trackOpsEvent(ctx, 'ops.diagnose.failed', {
          errorCode: err instanceof OpsError ? err.code : 'UNKNOWN',
        });
        return formatOpsFailure(err);
      }
    },
  },
});
