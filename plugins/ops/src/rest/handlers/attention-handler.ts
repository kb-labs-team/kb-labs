import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { getAttention } from '../../core/service.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    return getAttention();
  },
});
