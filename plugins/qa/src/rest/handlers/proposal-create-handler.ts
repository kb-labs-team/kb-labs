import {
  defineHandler,
  rethrowForRest,
  useConfig,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { QACreateProposalInput, QAPluginConfig } from '../../contracts/index.js';
import {
  computeCaseChangeDigest,
  createQAProposal,
  getOrBuildQAIndexSnapshot,
  resolveEffectiveQAConfig,
} from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, QACreateProposalInput>) {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { config, policyDigest } = resolveEffectiveQAConfig(cwd, runtimeConfig);
      const body = (input.body ?? {}) as QACreateProposalInput;

      const trimmedCaseId = body.caseId?.trim();
      const snapshot = trimmedCaseId
        ? await getOrBuildQAIndexSnapshot({
            cwd,
            runtimeConfig: config,
            cache: ctx.platform?.cache,
          })
        : null;
      const matchedCase = trimmedCaseId
        ? snapshot?.cases.find((c) => c.id === trimmedCaseId)
        : undefined;
      const matchedItem = trimmedCaseId
        ? snapshot?.caseItems.find((c) => c.id === trimmedCaseId)
        : undefined;

      return await createQAProposal({
        ctx,
        input: body,
        policyDigest,
        changeDigest:
          matchedCase && snapshot
            ? computeCaseChangeDigest(matchedCase, snapshot.claims, cwd)
            : undefined,
        moduleLabel: matchedItem?.module,
      });
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
