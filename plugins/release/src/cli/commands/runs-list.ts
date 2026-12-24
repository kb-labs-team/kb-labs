/**
 * `kb release runs list` — list tracked GitHub Actions release runs.
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { ReleaseRunsListResponse } from '../../contracts/index.js';
import { listCiRuns } from '../../core/versions-db.js';
import { findRepoRoot } from '../../shared/utils';

export interface RunsListFlags {
  workflow?: string;
  version?: string;
  'train-id'?: string;
  limit?: number;
  json?: boolean;
}

export default defineCommand({
  id: 'release:runs:list',
  description: 'List tracked GitHub Actions release workflow runs',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<RunsListFlags>,
    ): Promise<CommandResult<ReleaseRunsListResponse>> {
      const { flags } = input;
      const repoRoot = await findRepoRoot(ctx.cwd || process.cwd());
      const res = await listCiRuns(
        { repoRoot },
        {
          workflow: flags.workflow,
          version: flags.version,
          trainId: flags['train-id'],
          limit: flags.limit ?? 20,
        },
      );

      if (!flags.json) {
        ctx.ui?.sideBox?.({
          title: `Release CI Runs (${res.source})`,
          sections: [
            {
              header: `Runs (${res.runs.length})`,
              items:
                res.runs.length > 0
                  ? res.runs.map((r) => `#${r.runId} [${r.status}/${r.conclusion ?? '-'}] ${r.workflow}${r.version ? ` (${r.version})` : ''}`)
                  : ['No CI runs recorded yet — run `kb release versions update`'],
            },
          ],
          status: 'success',
        });
      }

      return res;
    },
  },
});
