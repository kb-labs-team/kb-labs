import {
  defineHandler,
  rethrowForRest,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { PreviewTunnel, StartPreviewInput } from '../contracts/index.js';
import { createProjectPreviewStore } from '../core/preview-store.js';

export interface StartPreviewRestOutput {
  readonly tunnel: PreviewTunnel;
}

export default defineHandler<unknown, RestInput<unknown, StartPreviewInput, unknown>, StartPreviewRestOutput>({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, StartPreviewInput, unknown>) {
    try {
      const store = createProjectPreviewStore(ctx);
      const tunnel = await store.start(ctx.projectId, input.body ?? { port: 0 });
      return { tunnel };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
