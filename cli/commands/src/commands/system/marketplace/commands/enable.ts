import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { post } from '../http.js';
import { resolveCliScope, scopeBody, CliScopeError } from '../scope.js';

interface EnableFlags { json?: boolean; scope?: string; 'dry-run'?: boolean }
interface EnableInput { argv?: string[]; flags?: EnableFlags }

export default defineCommand<unknown, EnableInput, { packageId: string; scope: string }>({
  id: 'marketplace:enable',
  description: 'Enable a package',

  handler: {
    async intent(_ctx: PluginCommandContextV3, input: EnableInput) {
      const packageId = input.argv?.[0] ?? '(unknown)';
      return {
        summary: `Enable package "${packageId}"`,
        operations: [{ type: 'update' as const, resource: 'plugin', details: { packageId, enabled: true } }],
      };
    },

    async execute(ctx: PluginCommandContextV3, input: EnableInput): Promise<CommandResult<{ packageId: string; scope: string }>> {
      const packageId = input.argv?.[0];
      const flags = (input.flags ?? input) as EnableFlags;

      if (!packageId) {
        return validationError('Specify a package to enable', 'Usage: kb marketplace enable <package-id>');
      }

      let scopeCtx;
      try {
        scopeCtx = await resolveCliScope(ctx.cwd, flags.scope);
      } catch (err) {
        return err instanceof CliScopeError ? validationError(err.message) : handleError(err);
      }

      try {
        await post('/packages/enable', { packageId, ...scopeBody(scopeCtx) });
        if (!flags.json) {
          ctx.ui?.success?.(`Enabled ${packageId} (${scopeCtx.scope})`);
        }
        return { packageId, scope: scopeCtx.scope };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
