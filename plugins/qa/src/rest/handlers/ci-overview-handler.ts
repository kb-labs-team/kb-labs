import { join } from 'node:path';
import { defineHandler, rethrowForRest, type PluginContextV3 } from '@kb-labs/sdk';
import { PATHS } from '../../contracts/index.js';
import { analyzeCiReliability, loadCiDossiers } from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      return analyzeCiReliability(loadCiDossiers(join(cwd, PATHS.CI_EVIDENCE_DIR)));
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
