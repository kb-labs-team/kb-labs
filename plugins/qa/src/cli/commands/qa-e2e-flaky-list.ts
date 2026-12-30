import {
  defineCommand,
  useConfig,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import { TRENDS_WINDOW, type QAPluginConfig } from '../../contracts/index.js';
import {
  FlakySnapshotStore,
  analyzeFlakyCases,
  buildCaseTimeline,
} from '../../core/index.js';
import type { QaE2eFlakyListFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<QaE2eFlakyListFlags>, unknown>({
  id: 'qa:e2e-flaky:list',
  description: 'Inspect flaky E2E specs across recorded CI runs (read-only overview or single-case drill-down)',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<QaE2eFlakyListFlags>): Promise<CommandResult> {
      const { flags } = input;
      const config = await useConfig<QAPluginConfig>();
      const cwd = ctx.cwd ?? process.cwd();
      const store = new FlakySnapshotStore(cwd, config?.historyMaxEntries);
      const json = Boolean(flags.agent || flags.json);

      const history = store.loadE2eFlakyHistory();
      const window = flags.window ?? TRENDS_WINDOW;

      if (flags.case) {
        const timeline = buildCaseTimeline(history.slice(-window), flags.case);
        if (!timeline) {
          return {
            ok: false,
            error: {
              code: 'KB_RUNTIME_INPUT_INVALID',
              message: `No history was found for case "${flags.case}".`,
              hint: 'Run `kb qa e2e flaky list --agent` to list known flaky specs, then rerun with a valid --case.',
            },
          };
        }
        if (json) {
          return timeline;
        }
        ctx.ui?.success?.(`Case timeline: ${timeline.caseKey}`, {
          sections: [
            {
              header: 'Summary',
              items: [
                `flakyScore: ${timeline.flakyScore}`,
                `streak: ${timeline.currentStreak.status} x${timeline.currentStreak.count}`,
                `firstFailure: ${timeline.firstFailure ?? 'none'}`,
              ],
            },
            {
              header: 'History',
              items: timeline.history.map(
                (h) =>
                  `${h.timestamp} [${h.gitCommit}] ${h.status}${
                    h.errorCategory ? ` (${h.errorCategory}: ${h.errorMessage ?? ''})` : ''
                  }`,
              ),
            },
          ],
        });
        return {};
      }

      const overview = analyzeFlakyCases(history, window);
      if (json) {
        return overview;
      }
      ctx.ui?.success?.(`E2E flaky overview (last ${overview.runsAnalyzed} runs)`, {
        sections: [
          {
            header: 'Summary',
            items: [
              `totalCases: ${overview.totalCases}, flakyCases: ${overview.flakyCases}`,
              `delta: +${overview.delta.new.length} new, -${overview.delta.fixed.length} fixed, ${overview.delta.unchanged.length} unchanged`,
            ],
          },
          {
            header: 'Top flaky cases',
            items: overview.top.map(
              (t) => `${t.case} — score ${t.flakyScore}, ${t.streak}, ${t.category}`,
            ),
          },
        ],
      });
      return {};
    },
  },
});
