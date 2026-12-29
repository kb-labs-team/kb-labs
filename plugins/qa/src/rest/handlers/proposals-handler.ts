import {
  defineHandler,
  rethrowForRest,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { QAProposalStatus, QAProposalsResponse } from '../../contracts/index.js';
import { listQAProposals } from '../../core/index.js';

interface ProposalsQuery {
  status?: QAProposalStatus;
  caseId?: string;
  limit?: string;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<ProposalsQuery>) {
    try {
      const query = input.query ?? {};
      const limit = query.limit ? Number.parseInt(query.limit, 10) : 100;
      const listed = await listQAProposals({
        ctx,
        status: query.status,
        caseId: query.caseId,
        limit: Number.isFinite(limit) ? limit : 100,
      });

      const response: QAProposalsResponse = {
        schema: 'kb.qa-proposals/v1',
        ...listed,
      };
      return response;
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
