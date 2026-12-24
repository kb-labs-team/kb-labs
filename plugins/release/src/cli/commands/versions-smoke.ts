/**
 * `kb release versions validate` — dispatch non-mutating public canary smoke verification
 * (`release-public-canary.yml`).
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { VersionSmokeResponse } from '../../contracts/index.js';
import { dispatchVersionSmoke } from '../../core/train/index.js';
import { findRepoRoot } from '../../shared/utils';

export interface VersionsSmokeFlags {
  version: string;
  'registry-url'?: string;
  'live-llm'?: boolean;
  repo?: string;
  json?: boolean;
}

export default defineCommand({
  id: 'release:versions:smoke',
  description: 'Run non-mutating public registry smoke check for a published version',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<VersionsSmokeFlags>,
    ): Promise<CommandResult<VersionSmokeResponse>> {
      const { flags } = input;
      const repoRoot = await findRepoRoot(ctx.cwd || process.cwd());
      const res = await dispatchVersionSmoke(
        {
          version: flags.version,
          registryUrl: flags['registry-url'],
          runLiveLlm: Boolean(flags['live-llm']),
          repo: flags.repo,
        },
        { store: { repoRoot } },
      );

      if (!flags.json) {
        ctx.ui?.sideBox?.({
          title: `Smoke Dispatched — ${res.version}`,
          sections: [
            {
              header: 'Workflow Run',
              items: [
                `Workflow: ${res.workflow}`,
                `Run ID: ${res.runId}`,
                `URL: ${res.runUrl}`,
              ],
            },
          ],
          status: 'success',
        });
      }

      return res;
    },
  },
});
