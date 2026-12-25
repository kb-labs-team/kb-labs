import {
  defineCommand,
  type CLIInput,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { PreviewTunnel } from '../contracts/index.js';
import { createProjectPreviewStore } from '../core/preview-store.js';
import type { PreviewStartFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<PreviewStartFlags>, PreviewTunnel>({
  id: 'preview:start',
  description: 'Start a temporary preview URL for a loopback port',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<PreviewStartFlags>,
    ): Promise<PreviewTunnel> {
      const { flags } = input;
      const store = createProjectPreviewStore(ctx);
      const tunnel = await store.start(ctx.projectId, {
        port: flags.port,
        ttlMinutes: flags.ttl,
        name: flags.name,
        host: flags.host,
        path: flags.path,
        previewDomain: flags.domain,
      });

      if (!flags.json) {
        ctx.ui?.success?.(`Preview ready: ${tunnel.url}`, {
          sections: [
            {
              items: [
                `id: ${tunnel.id}`,
                `target: ${tunnel.targetHost}:${tunnel.targetPort}${tunnel.path}`,
                `expiresAt: ${tunnel.expiresAt}`,
              ],
            },
          ],
        });
      }

      return tunnel;
    },
  },
});
