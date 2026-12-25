import {
  defineHandler,
  rethrowForRest,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { PreviewTunnel } from '../contracts/index.js';
import { createProjectPreviewStore } from '../core/preview-store.js';

export interface ListPreviewRestOutput {
  readonly tunnels: PreviewTunnel[];
}

export default defineHandler<unknown, RestInput, ListPreviewRestOutput>({
  async execute(ctx: PluginContextV3, _input: RestInput) {
    try {
      const store = createProjectPreviewStore(ctx);
      const tunnels = await store.list(ctx.projectId);
      return { tunnels };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
