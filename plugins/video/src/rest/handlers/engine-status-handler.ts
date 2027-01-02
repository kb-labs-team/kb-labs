import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { probeVideoEngine } from '../../core/index.js';
import { resolveRestVideoScope, rethrowVideoRestError } from './overview-handler.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'access');
      return await probeVideoEngine(scope);
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
