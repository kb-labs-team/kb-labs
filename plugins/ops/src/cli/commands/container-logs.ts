import { OpsError } from '../../contracts/errors.js';
import { getContainerLogs } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.container.logs',
  description: 'Fetch filtered and secret-redacted logs for a container over SSH',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const name = typeof input.flags['name'] === 'string' ? input.flags['name'] : undefined;
        if (!name) {
          throw new OpsError(
            'OPS_INVALID_INPUT',
            'Missing required --name flag.',
            'Pass --name <container-name> to fetch container logs.',
          );
        }
        const tail = typeof input.flags['tail'] === 'number' ? input.flags['tail'] : 100;
        const since = typeof input.flags['since'] === 'string' ? input.flags['since'] : undefined;
        const grep = typeof input.flags['grep'] === 'string' ? input.flags['grep'] : undefined;
        const logs = await getContainerLogs(ctx, {
          hostId: overrides.hostId,
          name,
          tail,
          since,
          grep,
          overrides,
        });
        return { exitCode: 0, result: logs };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
