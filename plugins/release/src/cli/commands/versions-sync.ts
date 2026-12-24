/**
 * `kb release versions update` — sync published versions, channel pointers, and CI runs
 * from npm dist-tags, GitHub Releases, and GitHub Actions.
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { VersionsSyncResponse } from '../../contracts/index.js';
import { syncPublishedVersions } from '../../core/versions-sync.js';
import { findRepoRoot } from '../../shared/utils';

export interface VersionsSyncFlags {
  repo?: string;
  'registry-url'?: string;
  package?: string;
  limit?: number;
  json?: boolean;
}

export default defineCommand({
  id: 'release:versions:sync',
  description: 'Sync published versions from npm dist-tags, GitHub Releases, and GitHub Actions',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<VersionsSyncFlags>,
    ): Promise<CommandResult<VersionsSyncResponse>> {
      const { flags } = input;
      const repoRoot = await findRepoRoot(ctx.cwd || process.cwd());
      const res = await syncPublishedVersions(
        {
          repo: flags.repo,
          registryUrl: flags['registry-url'],
          packageName: flags.package,
          limit: flags.limit,
        },
        { repoRoot },
      );

      if (!flags.json) {
        ctx.ui?.sideBox?.({
          title: `Synced Release Registry (${res.source})`,
          sections: [
            {
              header: 'Summary',
              items: [
                `Versions: ${res.versionsSynced}`,
                `Channels: ${res.channelsSynced}`,
                `CI Runs: ${res.runsSynced}`,
                ...(res.warnings.length > 0 ? [`Warnings: ${res.warnings.join('; ')}`] : []),
              ],
            },
          ],
          status: res.warnings.length > 0 ? 'warning' : 'success',
        });
      }

      return res;
    },
  },
});
