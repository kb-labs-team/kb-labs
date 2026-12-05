import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import type { PackageListing } from '@kb-labs/marketplace-contracts';
import { get } from '../../http.js';

interface SearchFlags { json?: boolean }
interface SearchInput { argv?: string[]; flags?: SearchFlags }
interface SearchResultData { entries: PackageListing[]; total: number }

export default defineCommand<unknown, SearchInput, SearchResultData>({
  id: 'marketplace:plugins:search',
  description: 'Search the KB Labs Marketplace Registry for plugins',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: SearchInput): Promise<CommandResult<SearchResultData>> {
      const flags = (input.flags ?? input) as SearchFlags;
      const query = (input.argv ?? []).join(' ').trim();
      if (!query) {
        return validationError('Specify a search query', 'Usage: kb marketplace plugins search <query>');
      }

      try {
        const response = await get<{ entries: PackageListing[] }>('/catalog', { q: query, kind: 'plugin' });
        const result = { entries: response.entries, total: response.entries.length };
        if (flags.json) { return result; }

        ctx.ui?.success?.(`${result.total} Marketplace plugins matching "${query}"`, {
          sections: [{
            header: 'Plugins',
            items: result.entries.map(entry =>
              `${entry.id}@${entry.version}${entry.installable === false ? ' (no install identity)' : ''}${entry.description ? ` — ${entry.description}` : ''}`,
            ),
          }],
        });
        return result;
      } catch (error) {
        return handleError(error);
      }
    },
  },
});
