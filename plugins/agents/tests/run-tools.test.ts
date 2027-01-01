import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryDocumentDatabase, mockCache, mockLogger } from '@kb-labs/sdk/testing';
import type { PluginContextV3 } from '@kb-labs/sdk';

const sdkMocks = vi.hoisted(() => ({
  useCache: vi.fn(),
  useMcp: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useCache: sdkMocks.useCache,
    useMcp: sdkMocks.useMcp,
  };
});

import { DEFAULT_RUN_SETTINGS, openRunTools } from '../src/run-tools.js';
import { AgentSDK } from '../src/sdk/index.js';
import type { IAgentRunner } from '../src/sdk/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-run-tools-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.resetAllMocks();
  sdkMocks.useCache.mockReturnValue(mockCache());
  sdkMocks.useMcp.mockReturnValue(undefined);
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('DEFAULT_RUN_SETTINGS', () => {
  it('defines default maxIterations, temperature, and toolPolicy', () => {
    expect(DEFAULT_RUN_SETTINGS).toEqual({
      maxIterations: 50,
      temperature: 0.1,
      toolPolicy: 'auto',
    });
  });
});

describe('openRunTools', () => {
  it('opens core tool pack, exposes policy helpers, creates runner, and disposes cleanly', async () => {
    const dir = makeTempDir();
    const db = new InMemoryDocumentDatabase();
    const ctx = {
      cwd: dir,
      tenantId: 't1',
      projectId: 'p1',
      hostContext: {
        securedMode: false,
        headers: {
          Authorization: 'Bearer abc',
          Cookie: 'sid=1',
          'X-Csrf-Token': 'csrf',
          'X-Ignored': 'nope',
        },
      },
      caller: {
        authenticated: true,
        userId: 'u1',
        permissions: ['plugin:@kb-labs/agents:run'],
      },
      platform: {
        logger: mockLogger(),
        documentDatabase: db,
      },
    } as unknown as Parameters<typeof openRunTools>[0];

    const tools = await openRunTools(ctx, {
      workingDir: dir,
      sessionId: 'sess-1',
      runId: 'run-1',
      task: 'Run a check',
      accessProfile: 'read-only',
    });

    const packs = tools.toolPacks();
    expect(packs.length).toBeGreaterThanOrEqual(1);
    expect(packs[0]?.id).toBe('core');
    expect(tools.registry).toBeDefined();

    const policy = tools.policy('ask', undefined, async () => undefined, () => {});
    expect(policy.mode).toBe('ask');
    expect(policy.accessProfile).toBe('read-only');
    expect(await policy.canConfirm()).toBe(false);
    expect(typeof policy.confirm).toBe('function');

    const prevFactory = AgentSDK.getRunnerFactory();
    const fakeRunner = { id: 'fake-runner' } as unknown as IAgentRunner;
    const factory = vi.fn(() => fakeRunner);
    AgentSDK.setRunnerFactory(factory);
    try {
      const runner = tools.createRunner({
        sessionId: 'sess-1',
        workingDir: dir,
        mode: 'execute',
        maxIterations: 5,
      });
      expect(runner).toBe(fakeRunner);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      AgentSDK.setRunnerFactory(prevFactory);
    }

    await expect(tools.dispose()).resolves.toBeUndefined();
  });

  it('skips MCP service creation when workingDir differs from root cwd', async () => {
    const rootDir = makeTempDir();
    const worktreeDir = makeTempDir();
    const db = new InMemoryDocumentDatabase();
    const ctx = {
      cwd: rootDir,
      tenantId: 't1',
      projectId: 'p1',
      hostContext: { securedMode: true },
      caller: {
        authenticated: true,
        userId: 'u1',
        permissions: ['plugin:@kb-labs/agents:run'],
      },
      platform: {
        logger: mockLogger(),
        documentDatabase: db,
      },
    } as unknown as Parameters<typeof openRunTools>[0] & Pick<PluginContextV3, 'caller'>;

    const tools = await openRunTools(ctx, {
      workingDir: worktreeDir,
      sessionStorageDir: rootDir,
      sessionId: 'sess-2',
      runId: 'run-2',
      task: 'Work inside worktree',
    });

    expect(sdkMocks.useMcp).not.toHaveBeenCalled();
    expect(tools.toolPacks().length).toBe(1);
    await tools.dispose();
  });
});
