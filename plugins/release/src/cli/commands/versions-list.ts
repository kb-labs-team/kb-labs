/**
 * `kb release versions list` — list synced published versions & channel pointers.
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { PublishedVersionChannel, VersionsListResponse } from '../../contracts/index.js';
import { listChannelPointers, listPublishedVersions } from '../../core/versions-db.js';
import { findRepoRoot } from '../../shared/utils';

export interface VersionsListFlags {
  channel?: PublishedVersionChannel;
  scope?: string;
  limit?: number;
  json?: boolean;
}

export default defineCommand({
  id: 'release:versions:list',
  description: 'List synced published versions and channel pointers',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<VersionsListFlags>,
    ): Promise<CommandResult<VersionsListResponse>> {
      const { flags } = input;
      const repoRoot = await findRepoRoot(ctx.cwd || process.cwd());
      const [verRes, chanRes] = await Promise.all([
        listPublishedVersions({ repoRoot }, {
          channel: flags.channel,
          scope: flags.scope,
          limit: flags.limit,
        }),
        listChannelPointers({ repoRoot }),
      ]);

      const payload: VersionsListResponse = {
        versions: verRes.versions,
        channels: chanRes.pointers,
        syncedAt: verRes.syncedAt,
        source: verRes.source,
      };

      if (!flags.json) {
        ctx.ui?.sideBox?.({
          title: `Published Versions (${payload.source})`,
          sections: [
            {
              header: 'Channels',
              items:
                payload.channels.length > 0
                  ? payload.channels.map((c) => `${c.channel}: ${c.currentVersion} (${c.npmDistTag ?? 'n/a'})`)
                  : ['No channels synced yet — run `kb release versions update`'],
            },
            {
              header: `Versions (${payload.versions.length})`,
              items: payload.versions.slice(0, 20).map(
                (v) => `${v.version} [${v.channel}] smoke=${v.smokeStatus}${v.npmDistTag ? ` tag=${v.npmDistTag}` : ''}`,
              ),
            },
          ],
          status: 'success',
        });
      }

      return payload;
    },
  },
});
