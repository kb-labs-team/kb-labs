import { join } from 'node:path';
import { defineHandler, rethrowForRest, type PluginContextV3 } from '@kb-labs/sdk';
import { PATHS } from '../../contracts/index.js';
import { analyzeCiReliability, getLatestCiSloSummary, loadCiDossiers } from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const [overview, slo] = await Promise.all([
        Promise.resolve(analyzeCiReliability(loadCiDossiers(join(cwd, PATHS.CI_EVIDENCE_DIR)))),
        getLatestCiSloSummary(ctx),
      ]);
      return slo ? { ...overview, slo } : overview;
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
