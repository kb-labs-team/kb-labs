import { defineCommand, type CLIInput, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { parseLlmReportInput } from '../../contracts.js';
import { runLlmReport } from '../../report.js';
import type { ReportFlags } from './flags.js';

export default defineCommand({
  id: 'analytics:report',
  description: 'Show project LLM spending',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<ReportFlags>) {
      const flags = input.flags;
      const report = await runLlmReport(ctx, parseLlmReportInput({
        days: flags.days, endDate: flags['end-date'], model: flags.model, resource: flags.resource, runId: flags['run-id'],
      }));
      if (!flags.json) {
        const { current, from, to, changeUsd, models } = report;
        const amount = (usd: number | null) => usd === null ? 'Unavailable'
          : usd.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
        ctx.ui?.info?.([
          `Estimated spend ${amount(current.usd)} · ${current.priced} of ${current.calls} calls priced`,
          `${from} – ${to} UTC · ${current.tokens} recorded tokens`,
          changeUsd === null ? 'No comparable period' : `Change vs previous period ${amount(changeUsd)}`,
          ...models.map(row => `${row.model}  ${amount(row.current.usd)}  ${row.current.calls} calls`),
        ].join('\n'));
      }
      return report;
    },
  },
});
