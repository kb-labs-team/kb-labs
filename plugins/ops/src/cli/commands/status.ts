import { OpsError } from '../../contracts/errors.js';
import { getStatus } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, trackOpsEvent, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.status',
  description: 'Compact triage summary of hosts, containers, S3 buckets, endpoints, and active anomalies',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const summary = await getStatus(ctx, {
          hostId: overrides.hostId,
          fresh: Boolean(input.flags['fresh']),
          overrides,
        });
        await trackOpsEvent(ctx, 'ops.status.checked', {
          overall: summary.overall,
          anomalyCount: summary.anomalies.length,
          hostCount: summary.hosts.length,
          fresh: Boolean(input.flags['fresh']),
        });
        return { exitCode: 0, result: summary };
      } catch (err) {
        await trackOpsEvent(ctx, 'ops.status.failed', {
          errorCode: err instanceof OpsError ? err.code : 'UNKNOWN',
        });
        return formatOpsFailure(err);
      }
    },
  },
});
