import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { post } from '../http.js';
import { resolveCliScope, scopeBody, CliScopeError } from '../scope.js';

interface RemoveFlags {
  json?: boolean;
  scope?: string;
  'dry-run'?: boolean;
}

interface RemoveInput {
  argv?: string[];
  flags?: RemoveFlags;
}

export default defineCommand<unknown, RemoveInput, { removed: string[]; scope: string }>({
  id: 'marketplace:remove',
  description: 'Remove installed package(s) from marketplace',

  handler: {
    async intent(_ctx: PluginCommandContextV3, input: RemoveInput) {
      const argv = input.argv ?? [];
      const packages = argv.length > 0 ? argv : ['(no packages specified)'];
      return {
        summary: `Remove ${packages.join(', ')} from marketplace`,
        operations: packages.map(pkg => ({
          type: 'delete' as const,
          resource: 'marketplace-package',
          details: { package: pkg },
        })),
      };
    },

    async execute(ctx: PluginCommandContextV3, input: RemoveInput): Promise<CommandResult<{ removed: string[]; scope: string }>> {
      const argv = input.argv ?? [];
      const flags = (input.flags ?? input) as RemoveFlags;

      if (argv.length === 0) {
        return validationError('Please specify at least one package to remove', 'Usage: kb marketplace remove <package>');
      }

      let scopeCtx;
      try {
        scopeCtx = await resolveCliScope(ctx.cwd, flags.scope);
      } catch (err) {
        return err instanceof CliScopeError ? validationError(err.message) : handleError(err);
      }

      try {
        await post('/packages/uninstall', {
          packageIds: argv,
          ...scopeBody(scopeCtx),
        });

        if (!flags.json) {
          ctx.ui?.success?.(`Removed from ${scopeCtx.scope}: ${argv.join(', ')}`);
        }
        return { removed: argv, scope: scopeCtx.scope };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
