import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { syncNow } from '../../core/service.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    return syncNow(ctx);
  },
});
