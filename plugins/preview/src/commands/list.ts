import {
  defineCommand,
  type CLIInput,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { PreviewTunnel } from '../contracts/index.js';
import { createProjectPreviewStore } from '../core/preview-store.js';
import type { PreviewListFlags } from './flags.js';

export interface PreviewListOutput {
  readonly tunnels: PreviewTunnel[];
}

export default defineCommand<unknown, CLIInput<PreviewListFlags>, PreviewListOutput>({
  id: 'preview:list',
  description: 'List preview URLs for the active project',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<PreviewListFlags>,
    ): Promise<PreviewListOutput> {
      const store = createProjectPreviewStore(ctx);
      const tunnels = await store.list(ctx.projectId);

      if (!input.flags.json) {
        if (tunnels.length === 0) {
          ctx.ui?.info?.('No preview URLs found for this project.');
        } else {
          ctx.ui?.success?.(`Found ${tunnels.length} preview URL(s)`, {
            sections: [
              {
                items: tunnels.map(
                  (tunnel) => `${tunnel.id} [${tunnel.status}] ${tunnel.url} -> ${tunnel.targetHost}:${tunnel.targetPort}`,
                ),
              },
            ],
          });
        }
      }

      return { tunnels };
    },
  },
});
