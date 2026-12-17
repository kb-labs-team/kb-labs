import { defineHandler, useConfig } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { createSlashCommandRegistry } from '../../shared/slash-commands.js';

export const slashCommandsHandler = defineHandler({
  async execute() {
    const config = await useConfig<AgentsPluginConfig>();
    return { commands: createSlashCommandRegistry(config?.slashCommands) };
  },
});
