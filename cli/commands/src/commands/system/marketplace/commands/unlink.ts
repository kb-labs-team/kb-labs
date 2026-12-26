import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { post } from '../http.js';
import { resolveCliScope, scopeBody, CliScopeError } from '../scope.js';

interface UnlinkFlags {
  json?: boolean;
  scope?: string;
  'dry-run'?: boolean;
}

interface UnlinkInput {
  argv?: string[];
  flags?: UnlinkFlags;
}

export default defineCommand<unknown, UnlinkInput, { packageId: string; scope: string }>({
  id: 'marketplace:unlink',
  description: 'Remove a local linked package registration',

  handler: {
    async intent(_ctx: PluginCommandContextV3, input: UnlinkInput) {
      const packageId = input.argv?.[0] ?? '(unknown)';
      return {
        summary: `Unlink local package "${packageId}"`,
        operations: [{ type: 'delete' as const, resource: 'plugin-link', details: { packageId } }],
      };
    },

    async execute(ctx: PluginCommandContextV3, input: UnlinkInput): Promise<CommandResult<{ packageId: string; scope: string }>> {
      const packageId = input.argv?.[0];
      const flags = (input.flags ?? input) as UnlinkFlags;

      if (!packageId) {
        return validationError('Specify a package ID to unlink', 'Usage: kb marketplace unlink <package-id>');
      }

      let scopeCtx;
      try {
        scopeCtx = await resolveCliScope(ctx.cwd, flags.scope);
      } catch (err) {
        return err instanceof CliScopeError ? validationError(err.message) : handleError(err);
      }

      try {
        await post('/packages/unlink', { packageId, ...scopeBody(scopeCtx) });
        if (!flags.json) {
          ctx.ui?.success?.(`Unlinked ${packageId} (${scopeCtx.scope})`);
        }
        return { packageId, scope: scopeCtx.scope };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
