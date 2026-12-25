import * as path from 'node:path';
import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { post } from '../http.js';
import { resolveCliScope, scopeBody, CliScopeError } from '../scope.js';

interface LinkFlags {
  link?: string;
  external?: boolean;
  scope?: string;
  json?: boolean;
  'dry-run'?: boolean;
}

interface LinkInput {
  argv?: string[];
  flags?: LinkFlags;
}

interface LinkResponse {
  id: string;
  version: string;
  primaryKind: string;
  provides: string[];
  packageRoot: string;
  scope: string;
}

export default defineCommand<unknown, LinkInput, { id: string; scope: string }>({
  id: 'marketplace:link',
  description: 'Link a local package for development',

  handler: {
    async intent(_ctx: PluginCommandContextV3, input: LinkInput) {
      const flags = (input.flags ?? input) as LinkFlags;
      const pluginPath = flags.link ?? input.argv?.[0] ?? '(unknown)';
      return {
        summary: `Link local package at "${pluginPath}"`,
        operations: [{ type: 'create' as const, resource: 'plugin-link', details: { path: pluginPath } }],
      };
    },

    async execute(ctx: PluginCommandContextV3, input: LinkInput): Promise<CommandResult<{ id: string; scope: string }>> {
      const flags = (input.flags ?? input) as LinkFlags;
      const pluginPath = flags.link ?? input.argv?.[0];

      if (!pluginPath) {
        return validationError('Specify a local package path to link', 'Usage: kb marketplace link <path> [--external]');
      }

      let scopeCtx;
      try {
        scopeCtx = await resolveCliScope(ctx.cwd, flags.scope);
      } catch (err) {
        return err instanceof CliScopeError ? validationError(err.message) : handleError(err);
      }

      if (!flags.external && (pluginPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(pluginPath))) {
        return validationError(
          'The link path must be relative to the selected scope directory.',
          'Provide a relative path or pass --external in local topology.',
        );
      }

      try {
        const targetPath = flags.external
          ? path.resolve(ctx.cwd ?? process.cwd(), pluginPath)
          : pluginPath;
        const result = await post<LinkResponse>('/packages/link', {
          path: targetPath,
          ...(flags.external ? { external: true } : {}),
          ...scopeBody(scopeCtx),
        });

        if (!flags.json) {
          ctx.ui?.success?.(`Linked ${result.id} (${result.scope})`, {
            sections: [
              {
                header: 'Trust',
                items: [`If execution is paused until trusted, run: kb marketplace trust grant ${result.id} --dev-path`],
              },
            ],
          });
        }
        return { id: result.id, scope: result.scope };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
