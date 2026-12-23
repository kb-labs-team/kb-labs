import { listAnomalies } from '../../core/service.js';
import { defineCommand, formatFinopsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'finops.anomalies',
  description: 'Return active renewal, budget, and GitHub Actions anomalies with evidence and nextTools',
  handler: {
    async execute(_ctx: PluginContextV3) {
      try {
        const result = await listAnomalies();
        return { exitCode: 0, result };
      } catch (err) {
        return formatFinopsFailure(err);
      }
    },
  },
});
