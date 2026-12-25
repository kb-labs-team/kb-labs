import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { getProjectOverview } from '../../project-analytics.js';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    return getProjectOverview(ctx, input.query);
  },
});
