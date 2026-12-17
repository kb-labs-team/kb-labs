import { defineCommand, type CLIInput, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { getProjectOverview } from '../../project-analytics.js';
import type { overviewFlags } from './project-flags.js';

export default defineCommand({
  id: 'analytics:overview',
  description: 'Show project analytics statistics',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<typeof overviewFlags.infer>) {
      const overview = await getProjectOverview(ctx);
      if (!input.flags.json) {
        ctx.ui?.info?.(`${overview.stats.totalEvents} events · ${Object.keys(overview.stats.byType).length} types · ${Object.keys(overview.stats.bySource).length} sources`);
      }
      return overview;
    },
  },
});
