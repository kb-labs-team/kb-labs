import { getCiReport } from '../../core/service.js';
import { defineCommand, formatFinopsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'finops.ci',
  description: 'Report GitHub Actions billable minutes, wasted share, macOS 10x share, cache usage, and top jobs',
  handler: {
    async execute(_ctx: PluginContextV3) {
      try {
        const report = await getCiReport();
        return { exitCode: 0, result: report };
      } catch (err) {
        return formatFinopsFailure(err);
      }
    },
  },
});
