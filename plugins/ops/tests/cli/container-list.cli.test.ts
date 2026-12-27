import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInMemoryOpsDb } from '../helpers/in-memory-db.js';

const sdkMocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
  useEnv: vi.fn(),
  useDocumentDatabase: vi.fn(),
  useActivity: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: sdkMocks.useConfig,
    useEnv: sdkMocks.useEnv,
    useDocumentDatabase: sdkMocks.useDocumentDatabase,
    useActivity: sdkMocks.useActivity,
  };
});

import type { PluginContextV3 } from '@kb-labs/sdk';
import collectCmd from '../../src/cli/commands/collect.js';
import containerListCmd from '../../src/cli/commands/container-list.js';

const TEST_CONFIG = {
  hosts: [
    {
      id: 'prod',
      label: 'Prod',
      ssh: { hostEnv: 'KB_OPS_HOST', userEnv: 'KB_OPS_USER', port: 22, connectTimeoutSec: 5 },
      docker: { discover: true, expected: ['api', 'worker'] },
      systemd: [],
      volumes: [],
    },
  ],
  buckets: [],
  endpoints: [],
  schedule: { fastCron: '*/5 * * * *', slowCron: '*/30 * * * *', retentionDays: 14 },
};

const REMOTE_JSON = JSON.stringify({
  hostname: 'prod-1',
  uptimeSec: 5000,
  cpu: { cores: 2, load1: 0.2, load5: 0.2, load15: 0.2 },
  memory: { totalBytes: 4_000_000_000, availableBytes: 3_000_000_000, usedBytes: 1_000_000_000, usedPct: 25 },
  disk: { mount: '/', totalBytes: 40_000_000_000, usedBytes: 10_000_000_000, usedPct: 25, inodesPct: 5 },
  containers: [
    {
      name: 'api',
      runtime: 'root',
      state: 'running',
      status: 'Up 1d (healthy)',
      health: 'healthy',
      healthLogs: [],
      restartCount: 0,
      oomKilled: false,
      exitCode: 0,
      image: 'api:1',
      imageDigest: 'sha256:111',
    },
    {
      name: 'worker',
      runtime: 'root',
      state: 'running',
      status: 'Up 2m (unhealthy)',
      health: 'unhealthy',
      healthLogs: [{ exitCode: 1, output: 'timeout' }],
      restartCount: 3,
      oomKilled: false,
      exitCode: 0,
      image: 'worker:1',
      imageDigest: 'sha256:222',
    },
  ],
  volumes: [],
  systemd: [],
});

function makeCtx(): PluginContextV3 {
  return {
    host: 'cli',
    api: {
      shell: { exec: vi.fn().mockResolvedValue({ code: 0, stdout: REMOTE_JSON, stderr: '', ok: true }) },
    },
    runtime: { fetch: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })) },
    platform: {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      notifier: { notify: vi.fn().mockResolvedValue(undefined) },
    },
  } as unknown as PluginContextV3;
}

describe('ops.container.list CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-container-list-all
  it('lists all discovered containers with count', async () => {
    const ctx = makeCtx();
    await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });

    const res = (await containerListCmd.execute(ctx, { flags: { json: true } })) as {
      exitCode: number;
      result: { containers: Array<{ name: string }>; count: number };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.count).toBe(2);
    expect(res.result.containers.map((c) => c.name)).toEqual(['api', 'worker']);
  });

  // audit: ops-container-list-unhealthy-only
  it('filters to unhealthy containers when --unhealthy-only is set', async () => {
    const ctx = makeCtx();
    await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });

    const res = (await containerListCmd.execute(ctx, { flags: { 'unhealthy-only': true, json: true } })) as {
      exitCode: number;
      result: { containers: Array<{ name: string; health: string }>; count: number };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.count).toBe(1);
    expect(res.result.containers[0]?.name).toBe('worker');
    expect(res.result.containers[0]?.health).toBe('unhealthy');
  });
});
