import {
  defineCommand,
  useConfig,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { QAPluginConfig, QAProposalTrigger } from '../../contracts/index.js';
import {
  QAProductError,
  computeCaseChangeDigest,
  createQAProposal,
  getOrBuildQAIndexSnapshot,
  resolveEffectiveQAConfig,
} from '../../core/index.js';
import type { QaProposalCreateFlags } from './flags.js';

const VALID_TRIGGERS = new Set<QAProposalTrigger>([
  'expectation_change',
  'scope_relaxation',
  'new_case',
  'unmapped_surface',
]);

export default defineCommand<unknown, CLIInput<QaProposalCreateFlags>, unknown>({
  id: 'qa:proposal:create',
  description: 'Create or update a QA case-change review proposal (decisions are restricted to Studio browser sessions)',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<QaProposalCreateFlags>): Promise<CommandResult> {
      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { config, policyDigest } = resolveEffectiveQAConfig(cwd, runtimeConfig);
      const rawTrigger = input.flags.trigger?.trim();

      if (rawTrigger && !VALID_TRIGGERS.has(rawTrigger as QAProposalTrigger)) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: `Invalid --trigger "${rawTrigger}".`,
            hint: 'Use expectation_change, scope_relaxation, new_case, or unmapped_surface.',
          },
        };
      }

      try {
        const snapshot = await getOrBuildQAIndexSnapshot({
          cwd,
          runtimeConfig: config,
          cache: ctx.platform?.cache,
        });
        const targetCaseId = input.flags.case?.trim();
        const matchedCase = targetCaseId
          ? snapshot.cases.find((c) => c.id === targetCaseId)
          : undefined;
        const matchedItem = targetCaseId
          ? snapshot.caseItems.find((c) => c.id === targetCaseId)
          : undefined;

        const proposal = await createQAProposal({
          ctx,
          policyDigest,
          changeDigest: matchedCase
            ? computeCaseChangeDigest(matchedCase, snapshot.claims, cwd)
            : undefined,
          moduleLabel: matchedItem?.module,
          dryRun: Boolean(input.flags['dry-run']),
          input: {
            caseId: targetCaseId,
            stepId: input.flags.step?.trim(),
            surfaceId: input.flags.surface?.trim(),
            title: input.flags.title?.trim(),
            reason: input.flags.reason ?? '',
            trigger: rawTrigger as QAProposalTrigger | undefined,
            baseSha: input.flags.base?.trim(),
            headSha: input.flags.head?.trim(),
          },
        });

        if (!input.flags.json) {
          ctx.ui?.success?.(
            input.flags['dry-run']
              ? `Dry-run proposal preview: ${proposal.title}`
              : `Created proposal ${proposal.id} (${proposal.status}) — review in Studio /p/qa?tab=review`,
          );
        }
        return proposal;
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
    },
  },
});
