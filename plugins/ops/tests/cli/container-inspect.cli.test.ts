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
import containerInspectCmd from '../../src/cli/commands/container-inspect.js';

const TEST_CONFIG = {
  hosts: [
    {
      id: 'prod',
      label: 'Prod',
      ssh: { hostEnv: 'KB_OPS_HOST', userEnv: 'KB_OPS_USER', port: 22, connectTimeoutSec: 5 },
      docker: { discover: true, expected: ['api'] },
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
      healthLogs: [{ exitCode: 0, output: 'ok' }],
      restartCount: 2,
      oomKilled: false,
      exitCode: 0,
      image: 'api:2',
      imageDigest: 'sha256:abc',
      cpuPct: 12.5,
      memPct: 40,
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

describe('ops.container.inspect CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-container-inspect-missing-name
  it('returns OPS_INVALID_INPUT when --name is missing', async () => {
    const ctx = makeCtx();
    const res = (await containerInspectCmd.execute(ctx, { flags: { json: true } })) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.error.code).toBe('OPS_INVALID_INPUT');
  });

  // audit: ops-container-inspect-found
  it('returns container detail and 24h baseline when present in latest snapshot', async () => {
    const ctx = makeCtx();
    await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });

    const res = (await containerInspectCmd.execute(ctx, { flags: { name: 'api', host: 'prod', json: true } })) as {
      exitCode: number;
      result: {
        hostId: string;
        container: { name: string; restartCount: number; imageDigest: string };
        baseline24h: { samples: number; avgCpuPct: number | null; avgMemPct: number | null };
      };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.hostId).toBe('prod');
    expect(res.result.container.name).toBe('api');
    expect(res.result.container.restartCount).toBe(2);
    expect(res.result.container.imageDigest).toBe('sha256:abc');
    expect(res.result.baseline24h.samples).toBeGreaterThanOrEqual(1);
  });

  // audit: ops-container-inspect-not-found
  it('returns OPS_CONTAINER_NOT_FOUND when container does not exist', async () => {
    const ctx = makeCtx();
    await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });

    const res = (await containerInspectCmd.execute(ctx, { flags: { name: 'unknown', json: true } })) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.error.code).toBe('OPS_CONTAINER_NOT_FOUND');
  });
});
