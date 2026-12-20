import { getStatus } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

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
        return { exitCode: 0, result: summary };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
