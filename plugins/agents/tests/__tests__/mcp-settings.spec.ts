import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveProjectId, resolveRuntimeStatePath, type PluginContextV3 } from '@kb-labs/sdk';
import type { McpServerConfig } from '../../src/contracts/index.js';
import { ProjectMcpService } from '../../src/mcp/project-service.js';
import { mcpServersHandler } from '../../src/rest/handlers/project-settings-handler.js';

const roots: string[] = [];
const previousHome = process.env.KB_HOME;
const previousGateway = process.env.KB_GATEWAY_URL;

afterEach(async () => {
  if (previousHome === undefined) { delete process.env.KB_HOME; } else { process.env.KB_HOME = previousHome; }
  if (previousGateway === undefined) { delete process.env.KB_GATEWAY_URL; } else { process.env.KB_GATEWAY_URL = previousGateway; }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agent-mcp-settings-'));
  roots.push(root);
  process.env.KB_HOME = join(root, 'home');
  const projectRoot = join(root, 'project');
  await mkdir(projectRoot);
  return { root, projectRoot, service: new ProjectMcpService(projectRoot) };
}

describe('built-in MCP settings handler', () => {
  // case: S-374.9
  it('exposes builtin metadata on GET /settings/mcp/servers without creating mcp-servers.json', async () => {
    const { projectRoot } = await fixture();
    process.env.KB_GATEWAY_URL = 'http://127.0.0.1:4025';
    const ctx = { cwd: projectRoot } as PluginContextV3;
    const result = await mcpServersHandler.execute(ctx, {});
    const expectedProjectId = deriveProjectId(await realpath(projectRoot));
    expect(result).toEqual({
      servers: [],
      securedMode: false,
      mcpAuthRequired: true,
      canMintTokens: true,
      builtin: {
        id: 'kb-labs',
        name: 'KB Labs',
        transport: 'http',
        url: `http://127.0.0.1:4025/api/v1/projects/${expectedProjectId}/mcp`,
      },
    });
    expect(existsSync(resolveRuntimeStatePath(projectRoot, ['agents', 'mcp-servers.json']))).toBe(false);
  });

  // case: S-374.9
  it('omits builtin metadata when the gateway URL is missing or invalid while keeping saved servers', async () => {
    const { projectRoot, service } = await fixture();
    const saved: McpServerConfig = {
      id: 'custom', name: 'Custom', transport: 'http',
      url: 'http://127.0.0.1:9999/mcp', enabled: false, allowedTools: [],
    };
    await service.save(saved);
    delete process.env.KB_GATEWAY_URL;
    const ctx = { cwd: projectRoot } as PluginContextV3;
    expect(await mcpServersHandler.execute(ctx, {})).toEqual({
      servers: [saved],
      securedMode: false,
      mcpAuthRequired: true,
      canMintTokens: true,
    });
    process.env.KB_GATEWAY_URL = 'http://user:pass@127.0.0.1:4025';
    expect(await mcpServersHandler.execute(ctx, {})).toEqual({
      servers: [saved],
      securedMode: false,
      mcpAuthRequired: true,
      canMintTokens: true,
    });
  });
});
