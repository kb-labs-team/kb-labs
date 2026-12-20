import { getDiff } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.diff',
  description: 'Compare current state against an earlier window to surface image digest changes, restart deltas, and volume/bucket growth',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const since = typeof input.flags['since'] === 'string' ? input.flags['since'] : '24h';
        const diffs = await getDiff({ hostId: overrides.hostId, since });
        return { exitCode: 0, result: { since, diffs } };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
