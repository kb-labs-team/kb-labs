import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { getProjectOverview } from '../../project-analytics.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    return getProjectOverview(ctx);
  },
});
