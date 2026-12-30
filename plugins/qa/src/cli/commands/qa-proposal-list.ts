import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { QAProposalStatus, QAProposalsResponse } from '../../contracts/index.js';
import { QAProductError, listQAProposals } from '../../core/index.js';
import type { QaProposalListFlags } from './flags.js';

const VALID_STATUSES = new Set<QAProposalStatus>(['pending', 'accepted', 'deferred', 'superseded']);

export default defineCommand<unknown, CLIInput<QaProposalListFlags>, unknown>({
  id: 'qa:proposal:list',
  description: 'List QA product-case review proposals for the current project',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<QaProposalListFlags>): Promise<CommandResult> {
      const rawStatus = input.flags.status?.trim();
      if (rawStatus && !VALID_STATUSES.has(rawStatus as QAProposalStatus)) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: `Invalid --status "${rawStatus}"; expected pending, accepted, deferred, or superseded.`,
            hint: 'Rerun `kb qa proposal list --status pending --json`.',
          },
        };
      }

      let listed: Awaited<ReturnType<typeof listQAProposals>>;
      try {
        listed = await listQAProposals({
          ctx,
          status: rawStatus as QAProposalStatus | undefined,
          caseId: input.flags.case?.trim(),
          limit: input.flags.limit,
        });
      } catch (error) {
        if (error instanceof QAProductError) {
          return {
            ok: false,
            error: {
              code: error.code,
              message: error.message,
              hint: error.hint,
              ...(error.details ? { details: error.details } : {}),
            },
          };
        }
        throw error;
      }

      const response: QAProposalsResponse = {
        schema: 'kb.qa-proposals/v1',
        ...listed,
      };

      if (!input.flags.json) {
        ctx.ui?.success?.(
          `${response.pendingCount} pending, ${response.decidedCount} decided proposal(s)`,
          {
            sections: [
              {
                header: 'Proposals',
                items:
                  response.items.length > 0
                    ? response.items.map(
                        (item) => `${item.id} [${item.status}] ${item.title} (${item.module})`,
                      )
                    : ['No proposals found.'],
              },
            ],
          },
        );
      }

      return response;
    },
  },
});
