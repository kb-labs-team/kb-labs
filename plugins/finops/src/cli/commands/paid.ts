import { FinopsError } from '../../contracts/index.js';
import { markItemPaid } from '../../core/service.js';
import { defineCommand, formatFinopsFailure, type PluginContextV3 } from './helpers.js';

export default defineCommand({
  id: 'finops.paid',
  description: 'Record a payment for a configured renewal item and advance its next due date',
  handler: {
    async execute(_ctx: PluginContextV3, input: { flags: Record<string, unknown> }) {
      try {
        const itemId = typeof input.flags['id'] === 'string' ? input.flags['id'].trim() : '';
        if (!itemId) {
          throw new FinopsError(
            'FINOPS_ITEM_NOT_FOUND',
            'Missing required flag --id.',
            'Run "kb finops due list --json" to inspect item IDs, then retry with --id <item-id>.',
          );
        }
        const amount = typeof input.flags['amount'] === 'number' && Number.isFinite(input.flags['amount'])
          ? input.flags['amount']
          : undefined;
        const note = typeof input.flags['note'] === 'string' ? input.flags['note'] : undefined;
        const res = await markItemPaid({ itemId, amount, note });
        return { exitCode: 0, result: res };
      } catch (err) {
        return formatFinopsFailure(err);
      }
    },
  },
});
