import {
  defineCommand,
  type CLIInput,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { PreviewTunnel } from '../contracts/index.js';
import { createProjectPreviewStore } from '../core/preview-store.js';
import type { PreviewStopFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<PreviewStopFlags>, PreviewTunnel>({
  id: 'preview:stop',
  description: 'Stop an active preview URL by ID',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<PreviewStopFlags>,
    ): Promise<PreviewTunnel> {
      const store = createProjectPreviewStore(ctx);
      const tunnel = await store.stop(ctx.projectId, input.flags.id);

      if (!input.flags.json) {
        ctx.ui?.success?.(`Preview stopped: ${tunnel.id}`, {
          sections: [{ items: [`status: ${tunnel.status}`, `url: ${tunnel.url}`] }],
        });
      }

      return tunnel;
    },
  },
});
