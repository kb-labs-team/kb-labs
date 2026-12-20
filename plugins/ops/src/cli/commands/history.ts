import { getHistory } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.history',
  description: 'Chronological snapshots, S3 samples, and incidents over a time window for root-cause correlation',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const since = typeof input.flags['since'] === 'string' ? input.flags['since'] : '24h';
        const entity = typeof input.flags['entity'] === 'string' ? input.flags['entity'] : undefined;
        const history = await getHistory({ hostId: overrides.hostId, since, entity });
        return { exitCode: 0, result: history };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
