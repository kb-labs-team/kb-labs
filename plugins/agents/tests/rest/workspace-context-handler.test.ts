import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockLogger } from '@kb-labs/sdk/testing';
import type { PluginContextV3 } from '@kb-labs/sdk';

const sdkMocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: sdkMocks.useConfig,
  };
});

import { workspaceContextHandler } from '../../src/rest/handlers/workspace-context-handler.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ws-ctx-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.resetAllMocks();
  sdkMocks.useConfig.mockResolvedValue(undefined);
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('workspaceContextHandler', () => {
  it('returns git branch, dirty count, instruction count, mcp servers, and llm readiness', async () => {
    const dir = makeTempDir();
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    writeFileSync(join(dir, 'AGENTS.md'), '# rules\n', 'utf8');
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
    writeFileSync(join(dir, 'dirty.txt'), 'untracked\n', 'utf8');

    sdkMocks.useConfig.mockResolvedValue({ backends: { default: 'codex' } });

    const ctx = {
      cwd: dir,
      hostContext: { securedMode: false },
      platform: {
        logger: mockLogger(),
        llm: {},
        mcp: {
          listServers: async () => [{ id: 'srv-1', name: 'Demo MCP', enabled: true }],
        },
      },
    } as unknown as PluginContextV3;

    const res = await workspaceContextHandler.execute(ctx);
    expect(res).toMatchObject({
      git: { branch: 'main', dirtyFiles: 1 },
      instructionsCount: 1,
      mcpServers: [{ id: 'srv-1', name: 'Demo MCP', enabled: true }],
      llmReady: true,
      defaultBackend: 'codex',
      securedMode: false,
    });
    expect(res.enabledSkillsCount).toBeGreaterThanOrEqual(0);
  });

  it('forces native defaultBackend in secured mode and degrades gracefully outside git repos', async () => {
    const dir = makeTempDir();
    sdkMocks.useConfig.mockResolvedValue({ backends: { default: 'codex' } });

    const ctx = {
      cwd: dir,
      hostContext: { securedMode: true },
      platform: {
        logger: mockLogger(),
        mcp: {
          listServers: async () => {
            throw new Error('mcp offline');
          },
        },
      },
    } as unknown as PluginContextV3;

    const res = await workspaceContextHandler.execute(ctx);
    expect(res).toMatchObject({
      git: { branch: null, dirtyFiles: 0 },
      instructionsCount: 0,
      mcpServers: [],
      llmReady: false,
      defaultBackend: 'native',
      securedMode: true,
    });
    expect(res.enabledSkillsCount).toBeGreaterThanOrEqual(0);
  });
});
