import { defineCommand, useConfig, type PluginCommandContextV3 } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { createSlashCommandRegistry } from '../../shared/slash-commands.js';
import { executeCliSlashCommand } from '../slash-command-runner.js';

type Input = { command?: string; 'session-id'?: string; 'proposal-id'?: string; decision?: string; json?: boolean };

export default defineCommand({
  id: 'agent:slash',
  description: 'List agent chat commands or review a session compaction',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: Input) {
      const flags = 'flags' in input ? (input as { flags: Input }).flags : input;
      try {
        const config = await useConfig<AgentsPluginConfig>();
        const commands = createSlashCommandRegistry(config?.slashCommands);
        const result = await executeCliSlashCommand(ctx.cwd, flags.command ?? '/help', commands, {
          sessionId: flags['session-id'], proposalId: flags['proposal-id'], decision: flags.decision,
        });
        if (!flags.json) { ctx.ui?.info?.(JSON.stringify(result, null, 2)); }
        return result;
      } catch (error) {
        return { ok: false as const, error: { code: 'KB_RUNTIME_INPUT_INVALID',
          message: error instanceof Error ? error.message : 'Could not run the command.',
          hint: 'Use `kb agent slash run --command /help`. Review a compaction proposal before applying it.' } };
      }
    },
  },
});
