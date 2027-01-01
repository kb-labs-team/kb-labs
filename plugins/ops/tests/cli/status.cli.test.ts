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
import statusCmd from '../../src/cli/commands/status.js';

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
  endpoints: [{ id: 'api', url: 'https://api.example.test/health', expectedStatus: [200], checkTls: false }],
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
  ],
  volumes: [],
  systemd: [],
});

function makeCtx() {
  const exec = vi.fn().mockResolvedValue({ code: 0, stdout: REMOTE_JSON, stderr: '', ok: true });
  const track = vi.fn().mockResolvedValue(undefined);
  const ctx = {
    host: 'cli',
    api: { shell: { exec } },
    runtime: { fetch: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })) },
    platform: {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      notifier: { notify: vi.fn().mockResolvedValue(undefined) },
      analytics: { track },
    },
  } as unknown as PluginContextV3;
  return { ctx, exec, track };
}

describe('ops.status CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-status-cached-summary
  // case: S-197.4
  it('returns cached triage summary without re-running SSH when --fresh is false', async () => {
    const { ctx, exec, track } = makeCtx();
    await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });
    exec.mockClear();
    track.mockClear();

    const res = (await statusCmd.execute(ctx, { flags: { json: true } })) as {
      exitCode: number;
      result: {
        overall: string;
        hosts: Array<{ id: string; status: string; containersTotal: number; containersHealthy: number }>;
        endpoints: Array<{ id: string; ok: boolean }>;
        activeIncidentCount: number;
      };
    };

    expect(res.exitCode).toBe(0);
    expect(exec).not.toHaveBeenCalled();
    expect(res.result.overall).toBe('ok');
    expect(res.result.hosts[0]).toMatchObject({ id: 'prod', status: 'ok', containersTotal: 1, containersHealthy: 1 });
    expect(res.result.endpoints[0]).toMatchObject({ id: 'api', ok: true });
    expect(res.result.activeIncidentCount).toBe(0);
    expect(track).toHaveBeenCalledWith('ops.status.checked', {
      overall: 'ok',
      anomalyCount: 0,
      hostCount: 1,
      fresh: false,
    });
  });

  // audit: ops-status-fresh
  it('triggers immediate collection when --fresh is true', async () => {
    const { ctx, exec } = makeCtx();
    const res = (await statusCmd.execute(ctx, { flags: { fresh: true, json: true } })) as {
      exitCode: number;
      result: { overall: string; freshnessSec: number | null };
    };

    expect(res.exitCode).toBe(0);
    expect(exec).toHaveBeenCalledOnce();
    expect(res.result.overall).toBe('ok');
    expect(res.result.freshnessSec).not.toBeNull();
  });

  // audit: ops-status-unknown-host
  it('returns OPS_HOST_NOT_FOUND when --host does not exist', async () => {
    const { ctx, track } = makeCtx();
    const res = (await statusCmd.execute(ctx, { flags: { host: 'unknown', json: true } })) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('OPS_HOST_NOT_FOUND');
    expect(track).toHaveBeenCalledWith('ops.status.failed', {
      errorCode: 'OPS_HOST_NOT_FOUND',
    });
  });
});
