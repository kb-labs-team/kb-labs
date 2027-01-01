import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defineHandler, rethrowForRest, useConfig, type PluginContextV3 } from '@kb-labs/sdk';
import type { AgentsPluginConfig, WorkspaceContextResponse } from '../../contracts/index.js';
import { listInstructionFiles, listSkillSettings } from '../../workspace/project-settings.js';
import { isSecuredMode } from './operator-gate.js';

const execFileAsync = promisify(execFile);

async function readGitInfo(cwd: string): Promise<{ branch: string | null; dirtyFiles: number }> {
  try {
    const [branchOut, statusOut] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout: 3000 }),
      execFileAsync('git', ['status', '--porcelain'], { cwd, timeout: 3000 }),
    ]);
    const branch = branchOut.stdout.trim() || null;
    const dirtyFiles = statusOut.stdout
      .split('\n')
      .filter((line) => line.trim().length > 0).length;
    return { branch, dirtyFiles };
  } catch {
    return { branch: null, dirtyFiles: 0 };
  }
}

export const workspaceContextHandler = defineHandler({
  async execute(ctx: PluginContextV3): Promise<WorkspaceContextResponse> {
    try {
      const config = await useConfig<AgentsPluginConfig>();
      const securedMode = isSecuredMode(ctx);
      const git = await readGitInfo(ctx.cwd);

      let instructionsCount = 0;
      try {
        instructionsCount = listInstructionFiles(ctx.cwd).filter((f) => f.exists).length;
      } catch {
        instructionsCount = 0;
      }

      let enabledSkillsCount = 0;
      try {
        enabledSkillsCount = listSkillSettings(ctx.cwd).filter((s) => s.enabled).length;
      } catch {
        enabledSkillsCount = 0;
      }

      let mcpServers: Array<{ id: string; name: string; enabled: boolean }> = [];
      try {
        const mcpClient = (ctx.platform as { mcp?: { listServers?: () => Promise<readonly { id: string; name: string; enabled: boolean }[]> } }).mcp;
        if (mcpClient?.listServers) {
          const list = await mcpClient.listServers();
          mcpServers = list.map((s) => ({ id: s.id, name: s.name, enabled: s.enabled }));
        }
      } catch {
        mcpServers = [];
      }

      const llmReady = Boolean((ctx.platform as { llm?: unknown }).llm);
      const configuredDefault = config?.backends?.default ?? 'native';
      const defaultBackend = securedMode ? 'native' : configuredDefault;

      return {
        git,
        instructionsCount,
        enabledSkillsCount,
        mcpServers,
        llmReady,
        defaultBackend,
        securedMode,
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default workspaceContextHandler;
