import { listContainers } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.container.list',
  description: 'List discovered and expected Docker containers (root and rootless) with health, restarts, and resource usage',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const containers = await listContainers({
          hostId: overrides.hostId,
          unhealthyOnly: Boolean(input.flags['unhealthy-only']),
        });
        return { exitCode: 0, result: { containers, count: containers.length } };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
