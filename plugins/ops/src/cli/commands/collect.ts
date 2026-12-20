import { OpsError } from '../../contracts/errors.js';
import { collectAll } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.collect',
  description: 'Run an immediate collection cycle (fast: host+endpoints, slow: adds S3+Restic+prune)',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const rawMode = input.flags['mode'] ?? 'fast';
        if (rawMode !== 'fast' && rawMode !== 'slow') {
          throw new OpsError(
            'OPS_INVALID_INPUT',
            `Invalid --mode value: "${String(rawMode)}".`,
            'Use --mode fast or --mode slow.',
          );
        }
        const result = await collectAll(ctx, {
          mode: rawMode,
          hostId: overrides.hostId,
          overrides,
        });
        return { exitCode: 0, result };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
