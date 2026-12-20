import { getResourceBreakdown } from '../../core/service.js';
import { defineCommand, extractOverrides, formatOpsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'ops.resources.breakdown',
  description: 'Detailed breakdown of disk/inodes, docker system df, volume sizes, top processes, CPU steal/iowait, and systemd units',
  handler: {
    async execute(ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const overrides = extractOverrides(input.flags);
        const hosts = await getResourceBreakdown({ hostId: overrides.hostId });
        return { exitCode: 0, result: { hosts } };
      } catch (err) {
        return formatOpsFailure(err);
      }
    },
  },
});
