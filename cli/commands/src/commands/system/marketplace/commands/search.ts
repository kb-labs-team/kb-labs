import { defineCommand, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { get } from '../http.js';

interface SearchFlags {
  kind?: string;
  json?: boolean;
}

interface SearchInput {
  argv?: string[];
  flags?: SearchFlags;
}

export interface SearchPackageSummary {
  handle: string;
  name: string;
  fullName: string;
  identity?: string;
  version: string;
  description?: string;
  primaryKind: string;
  featured?: boolean;
  badges?: string[];
  trust?: string;
  installs?: number;
}

export default defineCommand<unknown, SearchInput, SearchPackageSummary[]>({
  id: 'marketplace:search',
  description: 'Search public packages in the Marketplace Registry',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: SearchInput): Promise<CommandResult<SearchPackageSummary[]>> {
      const flags = (input.flags ?? input) as SearchFlags;
      const query = (input.argv ?? []).join(' ').trim();
      const kind = typeof flags.kind === 'string' && flags.kind.trim() ? flags.kind.trim() : undefined;

      try {
        const params: Record<string, string> = {};
        if (query) {
          params.q = query;
        }
        const raw = await get<SearchPackageSummary[] | { packages: SearchPackageSummary[]; configured: boolean }>(
          '/registry/catalog/packages',
          params,
        );
        const notConfigured = !Array.isArray(raw) && raw.configured === false;
        const packages = Array.isArray(raw) ? raw : raw.packages;
        const filtered = kind
          ? packages.filter((pkg) => pkg.primaryKind === kind)
          : packages;

        if (flags.json) {
          return filtered;
        }

        if (notConfigured) {
          ctx.ui?.info?.('Marketplace Registry is not configured. Configure marketplace.sources with "kb config" to browse Registry packages.');
          return filtered;
        }

        if (filtered.length === 0) {
          ctx.ui?.info?.(
            query
              ? `No Registry packages matched "${query}"${kind ? ` (kind=${kind})` : ''}.`
              : `No public Registry packages found${kind ? ` (kind=${kind})` : ''}.`,
          );
          return filtered;
        }

        ctx.ui?.success?.(
          `${filtered.length} package${filtered.length === 1 ? '' : 's'} found`,
          {
            sections: [{
              header: 'Packages',
              items: filtered.map((pkg) => {
                const id = pkg.identity ?? pkg.fullName;
                const trustTag = pkg.trust === 'trusted' ? ' · trusted' : '';
                const desc = pkg.description ? ` — ${pkg.description}` : '';
                return `${id}@${pkg.version} (${pkg.primaryKind}${trustTag})${desc}`;
              }),
            }],
          },
        );
        return filtered;
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
