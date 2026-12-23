import { getStatus } from '../../core/service.js';
import { defineCommand, formatFinopsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'finops.status',
  description: 'Compact triage summary of monthly burn, upcoming renewals, CI minutes, and anomalies',
  handler: {
    async execute(_ctx: PluginContextV3) {
      try {
        const status = await getStatus();
        return { exitCode: 0, result: status };
      } catch (err) {
        return formatFinopsFailure(err);
      }
    },
  },
});
