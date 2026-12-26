import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { get, post, del } from '../http.js';

interface SourcesFlags {
  json?: boolean;
  name?: string;
  key?: string;
  tier?: 'official' | 'corporate' | 'community';
  token?: string;
}

interface SourcesInput {
  argv?: string[];
  flags?: SourcesFlags;
}

export const sourcesList = defineCommand<unknown, SourcesInput, { sources: unknown[] }>({
  id: 'marketplace:sources:list',
  description: 'List configured Marketplace registry sources',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: SourcesInput): Promise<CommandResult<{ sources: unknown[] }>> {
      const flags = (input.flags ?? input) as SourcesFlags;
      try {
        const res = await get<{ data?: { sources?: unknown[] }; sources?: unknown[] }>('/sources');
        const sources = res.data?.sources ?? res.sources ?? [];
        if (!flags.json) {
          ctx.ui?.success?.(`Configured sources (${sources.length})`, {
            sections: sources.length > 0 ? [{ header: 'Sources', items: sources.map((s) => JSON.stringify(s)) }] : [],
          });
        }
        return { sources };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});

export const sourcesAdd = defineCommand<unknown, SourcesInput, { source: unknown; sources: unknown[] }>({
  id: 'marketplace:sources:add',
  description: 'Add or update a named Marketplace registry source',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: SourcesInput): Promise<CommandResult<{ source: unknown; sources: unknown[] }>> {
      const url = input.argv?.[0];
      const flags = (input.flags ?? input) as SourcesFlags;
      if (!url || !flags.name || !flags.key) {
        return validationError(
          'Specify registry URL, --name, and --key',
          'Usage: kb marketplace sources add <url> --name <name> --key <ed25519-public-key>',
        );
      }
      try {
        const res = await post<{ data?: { source?: unknown; sources?: unknown[] }; source?: unknown; sources?: unknown[] }>('/sources', {
          name: flags.name,
          url,
          signingPublicKey: flags.key,
          tier: flags.tier ?? 'corporate',
          ...(flags.token ? { authToken: flags.token } : {}),
        });
        const data = res.data ?? res;
        if (!flags.json) {
          ctx.ui?.success?.(`Saved registry source "${flags.name}"`);
        }
        return { source: data.source, sources: data.sources ?? [] };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});

export const sourcesRemove = defineCommand<unknown, SourcesInput, { removed: string; sources: unknown[] }>({
  id: 'marketplace:sources:remove',
  description: 'Remove a named Marketplace registry source',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: SourcesInput): Promise<CommandResult<{ removed: string; sources: unknown[] }>> {
      const name = input.argv?.[0];
      const flags = (input.flags ?? input) as SourcesFlags;
      if (!name) {
        return validationError('Specify a source name to remove', 'Usage: kb marketplace sources remove <name>');
      }
      try {
        const res = await del<{ data?: { removed?: string; sources?: unknown[] }; removed?: string; sources?: unknown[] }>(`/sources/${encodeURIComponent(name)}`);
        const data = res.data ?? res;
        if (!flags.json) {
          ctx.ui?.success?.(`Removed registry source "${name}"`);
        }
        return { removed: data.removed ?? name, sources: data.sources ?? [] };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
