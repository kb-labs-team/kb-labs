import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { post } from '../http.js';
import { resolveCliScope, scopeBody, CliScopeError } from '../scope.js';

interface DisableFlags { json?: boolean; scope?: string; 'dry-run'?: boolean }
interface DisableInput { argv?: string[]; flags?: DisableFlags }

export default defineCommand<unknown, DisableInput, { packageId: string; scope: string }>({
  id: 'marketplace:disable',
  description: 'Disable a package',

  handler: {
    async intent(_ctx: PluginCommandContextV3, input: DisableInput) {
      const packageId = input.argv?.[0] ?? '(unknown)';
      return {
        summary: `Disable package "${packageId}"`,
        operations: [{ type: 'update' as const, resource: 'plugin', details: { packageId, enabled: false } }],
      };
    },

    async execute(ctx: PluginCommandContextV3, input: DisableInput): Promise<CommandResult<{ packageId: string; scope: string }>> {
      const packageId = input.argv?.[0];
      const flags = (input.flags ?? input) as DisableFlags;

      if (!packageId) {
        return validationError('Specify a package to disable', 'Usage: kb marketplace disable <package-id>');
      }

      let scopeCtx;
      try {
        scopeCtx = await resolveCliScope(ctx.cwd, flags.scope);
      } catch (err) {
        return err instanceof CliScopeError ? validationError(err.message) : handleError(err);
      }

      try {
        await post('/packages/disable', { packageId, ...scopeBody(scopeCtx) });
        if (!flags.json) {
          ctx.ui?.success?.(`Disabled ${packageId} (${scopeCtx.scope})`);
        }
        return { packageId, scope: scopeCtx.scope };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
