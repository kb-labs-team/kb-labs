import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import type { PreviewTunnel, StartPreviewInput } from '../contracts/index.js';
import { createProjectPreviewStore } from '../core/preview-store.js';

export interface StartPreviewWorkflowOutput {
  readonly tunnel: PreviewTunnel;
}

export default defineHandler<unknown, StartPreviewInput, StartPreviewWorkflowOutput>({
  async execute(ctx: PluginContextV3, input: StartPreviewInput) {
    const store = createProjectPreviewStore(ctx);
    const tunnel = await store.start(ctx.projectId, input);
    return { tunnel };
  },
});
