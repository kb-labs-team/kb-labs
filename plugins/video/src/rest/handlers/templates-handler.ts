import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import { SCENE_TEMPLATES_CATALOG } from '../../core/index.js';
import { resolveRestVideoScope, rethrowVideoRestError } from './overview-handler.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    try {
      await resolveRestVideoScope(ctx, 'access');
      return {
        templates: SCENE_TEMPLATES_CATALOG,
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
