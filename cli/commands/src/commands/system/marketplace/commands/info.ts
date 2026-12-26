import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { get } from '../http.js';
import { resolveCliQueryScope, CliScopeError } from '../scope.js';

interface InfoFlags {
  json?: boolean;
  scope?: string;
}

interface InfoInput {
  argv?: string[];
  flags?: InfoFlags;
}

interface InstalledEntry {
  id: string;
  version: string;
  primaryKind?: string;
  source?: string;
  scope?: string;
  enabled?: boolean;
  trust?: string;
  integrity?: string;
  artifactSha256?: string;
  signatureStatus?: string;
  permissions?: string[];
  studioRoute?: string;
}

export default defineCommand<unknown, InfoInput, { package: InstalledEntry | null; trustCommand?: string }>({
  id: 'marketplace:info',
  description: 'Inspect package metadata, trust status, and Studio routes',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: InfoInput): Promise<CommandResult<{ package: InstalledEntry | null; trustCommand?: string }>> {
      const packageId = input.argv?.[0];
      const flags = (input.flags ?? input) as InfoFlags;

      if (!packageId) {
        return validationError('Specify a package ID to inspect', 'Usage: kb marketplace info <package-id>');
      }

      let scopeCtx;
      try {
        scopeCtx = await resolveCliQueryScope(ctx.cwd, flags.scope ?? 'all');
      } catch (err) {
        return err instanceof CliScopeError ? validationError(err.message) : handleError(err);
      }

      try {
        const query: Record<string, string> = { scope: scopeCtx.scope };
        if (scopeCtx.projectRoot) { query.projectRoot = scopeCtx.projectRoot; }
        const list = await get<{ entries?: InstalledEntry[]; packages?: InstalledEntry[] }>('/packages', query);
        const match = (list.entries ?? list.packages ?? []).find((entry) => entry.id === packageId) ?? null;

        if (!match) {
          if (!flags.json) {
            ctx.ui?.info?.(`Package ${packageId} is not installed (${scopeCtx.scope}).`);
          }
          return { package: null };
        }

        const trustCommand = match.trust === 'untrusted' ? `kb marketplace trust grant ${match.id}` : undefined;
        if (!flags.json) {
          ctx.ui?.success?.(`${match.id}@${match.version || '0.0.0'}`, {
            sections: [
              {
                header: 'Details',
                items: [
                  `Kind: ${match.primaryKind ?? 'plugin'}`,
                  `Scope: ${match.scope ?? scopeCtx.scope}`,
                  `Source: ${match.source ?? 'unknown'}`,
                  `Enabled: ${match.enabled === false ? 'no' : 'yes'}`,
                  `Trust: ${match.trust ?? 'unknown'}`,
                  ...(match.artifactSha256 ? [`SHA-256: ${match.artifactSha256}`] : []),
                  ...(match.integrity ? [`Integrity: ${match.integrity}`] : []),
                  ...(match.permissions && match.permissions.length > 0 ? [`Permissions: ${match.permissions.join(', ')}`] : []),
                  ...(match.studioRoute ? [`Open in Studio: ${match.studioRoute}`] : []),
                  ...(trustCommand ? [`Next step: ${trustCommand}`] : []),
                ],
              },
            ],
          });
        }
        return { package: match, ...(trustCommand ? { trustCommand } : {}) };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
