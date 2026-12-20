import { OpsError } from '../../contracts/errors.js';
import { inspectContainer } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.container.inspect',
  description: 'Deep inspection of a single container: exit code, OOMKilled, restart count, last 5 healthcheck logs, image digest, and 24h baseline',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const name = typeof input.flags['name'] === 'string' ? input.flags['name'] : undefined;
        if (!name) {
          throw new OpsError(
            'OPS_INVALID_INPUT',
            'Missing required --name flag.',
            'Pass --name <container-name> to inspect a container.',
          );
        }
        const detail = await inspectContainer({ hostId: overrides.hostId, name });
        return { exitCode: 0, result: detail };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
