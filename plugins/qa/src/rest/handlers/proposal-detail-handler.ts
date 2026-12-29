import {
  defineHandler,
  rethrowForRest,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { QAProposalDetailResponse } from '../../contracts/index.js';
import { getQAProposalById } from '../../core/index.js';

interface ProposalDetailParams {
  proposalId?: string;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, unknown, ProposalDetailParams>,
  ): Promise<QAProposalDetailResponse> {
    try {
      const proposalId = input.params?.proposalId ?? '';
      const proposal = await getQAProposalById({ ctx, proposalId });
      return {
        schema: 'kb.qa-proposal-detail/v1',
        proposal,
      };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
