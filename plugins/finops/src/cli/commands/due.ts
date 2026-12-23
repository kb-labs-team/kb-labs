import { listRenewals } from '../../core/service.js';
import { defineCommand, formatFinopsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'finops.due',
  description: 'List upcoming and overdue infrastructure renewals sorted by next due date',
  handler: {
    async execute(_ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const summary = await listRenewals();
        const daysFlag = input.flags['days'];
        const maxDays = typeof daysFlag === 'number' && Number.isFinite(daysFlag) ? daysFlag : undefined;
        const items = maxDays !== undefined
          ? summary.items.filter((item) => item.enabled && item.daysUntilDue <= maxDays)
          : summary.items;
        return { exitCode: 0, result: { ...summary, items } };
      } catch (err) {
        return formatFinopsFailure(err);
      }
    },
  },
});
