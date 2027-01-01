import { AdapterUnavailableError, defineCommand, handleError, useLLM, type CLIInput, type PluginCommandContextV3 } from '@kb-labs/sdk';
import type { CommandResult } from '@kb-labs/sdk';
import { QueryRequestSchema, type AskFlags, type AgentResponse } from '../../contracts/index.js';
import { buildMind, loadConfig } from '../../platform';

type AskResult = CommandResult<AgentResponse>;

export default defineCommand<unknown, CLIInput<AskFlags>, AgentResponse>({
  id: 'mind:ask',
  description: 'Ask a question and get a grounded answer with citations',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<AskFlags>): Promise<AskResult> {
      const { flags } = input;
      // `--agent` == `--format json`: the machine-readable agent contract.
      const json = flags.agent || flags.format === 'json' || flags.json;
      try {
        const req = QueryRequestSchema.parse({
          text: flags.text,
          indexId: flags.index,
          mode: flags.mode,
          snippet: flags.snippet,
        });
        const config = await loadConfig();
        const mode = req.mode ?? 'auto';
        if (config.modes[mode].useLLM && !useLLM()) {
          throw new AdapterUnavailableError('llm', 'not-configured');
        }
        const mind = await buildMind(ctx.cwd);
        const res = await mind.ask(req);

        if (json) {
          if (!flags.json) {
            const ui = ctx.ui as (typeof ctx.ui & { json?: (data: unknown) => void }) | undefined;
            if (ui?.json) {
              ui.json(res);
            } else {
              process.stdout.write(JSON.stringify(res, null, 2) + '\n');
            }
          }
          return res;
        }

        const head = res.abstained
          ? `⚠ low confidence (${res.confidence.toFixed(2)}) — answer may be unreliable`
          : `answer (confidence ${res.confidence.toFixed(2)})`;
        ctx.ui?.success?.(head, {
          sections: [
            { header: 'Answer', items: [res.answer] },
            {
              header: 'Sources',
              items: res.sources.map(
                (s) => `${s.file}:${s.lines[0]}-${s.lines[1]} [${s.matchedBy}${s.stale ? ', stale' : ''}]`,
              ),
            },
          ],
        });
        return res;
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
