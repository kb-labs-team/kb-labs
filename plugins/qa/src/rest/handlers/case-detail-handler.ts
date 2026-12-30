import {
  defineHandler,
  rethrowForRest,
  useConfig,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { QAPluginConfig } from '../../contracts/index.js';
import {
  QAProductError,
  aggregateQARuns,
  buildQACaseDetail,
  getOrBuildQAIndexSnapshot,
  resolveScopeContext,
} from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, unknown, { caseId?: string }>,
  ) {
    try {
      const caseId = input.params?.caseId?.trim();
      if (!caseId) {
        throw new QAProductError({
          code: 'KB_RUNTIME_INPUT_INVALID',
          statusCode: 400,
          message: 'Case ID parameter is required.',
          hint: 'Request `/v1/plugins/qa/cases/<S-###>`.',
        });
      }

      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { projectId } = resolveScopeContext(ctx);
      const { stepStatusesByProfile } = await aggregateQARuns({
        cwd,
        projectId,
        db: ctx.platform?.documentDatabase,
        historyMaxEntries: runtimeConfig?.historyMaxEntries,
      });

      const snapshot = await getOrBuildQAIndexSnapshot({
        cwd,
        runtimeConfig,
        cache: ctx.platform?.cache,
        stepStatusesByProfile,
      });

      const detail = buildQACaseDetail(snapshot, caseId);
      if (!detail) {
        throw new QAProductError({
          code: 'KB_RUNTIME_INPUT_INVALID',
          statusCode: 404,
          message: `Case "${caseId}" was not found in the catalog.`,
          hint: 'Check the case ID in `/p/qa?tab=cases`.',
        });
      }
      return detail;
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
