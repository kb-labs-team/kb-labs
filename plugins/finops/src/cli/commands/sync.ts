import { syncNow } from '../../core/service.js';
import { defineCommand, formatFinopsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'finops.sync',
  description: 'Collect fresh GitHub Actions telemetry snapshots and recompute anomalies',
  handler: {
    async execute(ctx: PluginContextV3) {
      try {
        const result = await syncNow(ctx);
        return { exitCode: 0, result };
      } catch (err) {
        return formatFinopsFailure(err);
      }
    },
  },
});
