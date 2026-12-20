import { defineCommand, handleError, type CLIInput, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';
import { deleteToken } from '@kb-labs/sdk/gateway';
import { resolveRegistryTarget } from '../registry-http.js';

interface HubAuthLogoutFlags {
  registry?: string;
  json?: boolean;
}

interface HubAuthLogoutResult {
  registryUrl: string;
  removed: boolean;
}

export default defineCommand<unknown, CLIInput<HubAuthLogoutFlags>, HubAuthLogoutResult | undefined>({
  id: 'marketplace:auth:logout',
  description: 'Remove the saved API token for a KB Labs Registry origin',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<HubAuthLogoutFlags>): Promise<CommandResult<HubAuthLogoutResult | undefined>> {
      const { flags = {} } = input;
      try {
        const target = await resolveRegistryTarget({ registryUrl: flags.registry, cwd: ctx.cwd });
        const removed = await deleteToken(target.origin);

        if (!flags.json) {
          ctx.ui?.write?.(removed
            ? `Removed saved API token for ${target.origin}.\n`
            : `No saved API token found for ${target.origin}.\n`);
        }

        return { registryUrl: target.origin, removed };
      } catch (err) {
        return handleError(err, ctx.requestId);
      }
    },
  },
});
