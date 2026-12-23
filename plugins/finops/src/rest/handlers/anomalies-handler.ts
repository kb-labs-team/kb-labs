import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { listAnomalies } from '../../core/service.js';

export default defineHandler({
  async execute(_ctx: PluginContextV3) {
    return listAnomalies();
  },
});
