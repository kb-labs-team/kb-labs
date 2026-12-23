import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { listRenewals } from '../../core/service.js';

export default defineHandler({
  async execute(_ctx: PluginContextV3) {
    return listRenewals();
  },
});
