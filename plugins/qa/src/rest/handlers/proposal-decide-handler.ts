import {
  defineHandler,
  rethrowForRest,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { QADecideProposalInput } from '../../contracts/index.js';
import { QAProductError, decideQAProposal } from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, QADecideProposalInput, { proposalId?: string }>,
  ) {
    try {
      const proposalId = input.params?.proposalId?.trim();
      if (!proposalId) {
        throw new QAProductError({
          code: 'KB_RUNTIME_INPUT_INVALID',
          statusCode: 400,
          message: 'Proposal ID parameter is required.',
          hint: 'Submit POST `/v1/plugins/qa/proposals/<id>/decide`.',
        });
      }
      return await decideQAProposal({
        ctx,
        proposalId,
        input: (input.body ?? {}) as QADecideProposalInput,
      });
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
