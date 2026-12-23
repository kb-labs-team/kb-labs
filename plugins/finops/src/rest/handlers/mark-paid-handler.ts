import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { FinopsError } from '../../contracts/index.js';
import { markItemPaid } from '../../core/service.js';

interface MarkPaidBody {
  itemId?: string;
  amount?: number;
  note?: string;
  paidAt?: string;
}

export default defineHandler({
  async execute(_ctx: PluginContextV3, input: { body?: MarkPaidBody } = {}) {
    const body = input.body ?? {};
    if (typeof body.itemId !== 'string' || body.itemId.trim().length === 0) {
      throw new FinopsError(
        'FINOPS_ITEM_NOT_FOUND',
        'Request body must include a non-empty itemId.',
        'Pass { "itemId": "<configured-id>" } to POST /v1/plugins/finops/renewals/paid.',
      );
    }
    return markItemPaid({
      itemId: body.itemId.trim(),
      ...(typeof body.amount === 'number' && Number.isFinite(body.amount) ? { amount: body.amount } : {}),
      ...(typeof body.note === 'string' && body.note.trim().length > 0 ? { note: body.note.trim() } : {}),
      ...(typeof body.paidAt === 'string' && body.paidAt.trim().length > 0 ? { paidAt: body.paidAt.trim() } : {}),
    });
  },
});
