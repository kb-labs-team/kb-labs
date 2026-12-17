import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { getAgentWorkspace, inspectWorkspaceDiff } from '../../workspace/agent-workspace.js';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown>) {
    try {
      const { runId } = input.params as { runId: string };
      const workspace = await getAgentWorkspace(runId, ctx.cwd);
      if (!workspace) { throw new Error('No isolated workspace is available for this run in the current project'); }
      return { workspaceId: workspace.workspaceId, ...await inspectWorkspaceDiff(workspace) };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
