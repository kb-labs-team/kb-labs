import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { parseLlmReportInput } from '../../contracts.js';
import { runLlmReport } from '../../report.js';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    return runLlmReport(ctx, parseLlmReportInput(input.query));
  },
});
