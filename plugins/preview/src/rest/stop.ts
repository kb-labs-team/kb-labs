import {
  defineHandler,
  rethrowForRest,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { PreviewTunnel } from '../contracts/index.js';
import { createProjectPreviewStore } from '../core/preview-store.js';

export interface StopPreviewParams {
  readonly tunnelId: string;
}

export interface StopPreviewRestOutput {
  readonly tunnel: PreviewTunnel;
}

export default defineHandler<unknown, RestInput<unknown, unknown, StopPreviewParams>, StopPreviewRestOutput>({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, unknown, StopPreviewParams>) {
    try {
      const tunnelId = input.params?.tunnelId ?? '';
      const store = createProjectPreviewStore(ctx);
      const tunnel = await store.stop(ctx.projectId, tunnelId);
      return { tunnel };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
