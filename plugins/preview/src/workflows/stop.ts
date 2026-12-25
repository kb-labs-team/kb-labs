import { defineHandler, type PluginContextV3 } from '@kb-labs/sdk';
import type { PreviewTunnel } from '../contracts/index.js';
import { createProjectPreviewStore } from '../core/preview-store.js';

export interface StopPreviewWorkflowInput {
  readonly tunnelId: string;
}

export interface StopPreviewWorkflowOutput {
  readonly tunnel: PreviewTunnel;
}

export default defineHandler<unknown, StopPreviewWorkflowInput, StopPreviewWorkflowOutput>({
  async execute(ctx: PluginContextV3, input: StopPreviewWorkflowInput) {
    const store = createProjectPreviewStore(ctx);
    const tunnel = await store.stop(ctx.projectId, input.tunnelId);
    return { tunnel };
  },
});
