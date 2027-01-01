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
import diagnoseCmd from '../../src/cli/commands/diagnose.js';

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

function makeRemoteJson(health: 'healthy' | 'unhealthy') {
  return JSON.stringify({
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
        status: health === 'healthy' ? 'Up 1d (healthy)' : 'Up 2m (unhealthy)',
        health,
        healthLogs: health === 'healthy' ? [] : [{ exitCode: 1, output: '500 error' }],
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
}

function makeCtx(stdout: string) {
  const exec = vi.fn().mockResolvedValue({ code: 0, stdout, stderr: '', ok: true });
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

describe('ops.diagnose CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-diagnose-fresh-healthy
  // case: S-197.4
  it('returns ok overall and empty anomalies when --fresh collects a healthy snapshot', async () => {
    const { ctx, exec, track } = makeCtx(makeRemoteJson('healthy'));
    const res = (await diagnoseCmd.execute(ctx, { flags: { fresh: true, json: true } })) as {
      exitCode: number;
      result: { overall: string; freshnessSec: number | null; sourceStatus: unknown; anomalies: unknown[] };
    };

    expect(res.exitCode).toBe(0);
    expect(track).toHaveBeenCalledWith('ops.diagnose.checked', {
      overall: 'ok',
      anomalyCount: 0,
      fresh: true,
    });
    expect(exec).toHaveBeenCalledOnce();
    expect(res.result.overall).toBe('ok');
    expect(res.result.anomalies).toEqual([]);
    expect(res.result.freshnessSec).not.toBeNull();
  });

  // audit: ops-diagnose-unhealthy-anomaly
  it('surfaces anomalies when an expected container is unhealthy', async () => {
    const { ctx } = makeCtx(makeRemoteJson('unhealthy'));
    const res = (await diagnoseCmd.execute(ctx, { flags: { fresh: true, json: true } })) as {
      exitCode: number;
      result: { overall: string; anomalies: Array<{ entityId: string }> };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.overall).not.toBe('ok');
    expect(res.result.anomalies.some((a) => a.entityId.includes('api'))).toBe(true);
  });

  // audit: ops-diagnose-unknown-host
  it('returns OPS_HOST_NOT_FOUND for unknown --host', async () => {
    const { ctx, track } = makeCtx(makeRemoteJson('healthy'));
    const res = (await diagnoseCmd.execute(ctx, { flags: { host: 'nope', json: true } })) as {
      exitCode: number;
      result: { error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.error.code).toBe('OPS_HOST_NOT_FOUND');
    expect(track).toHaveBeenCalledWith('ops.diagnose.failed', {
      errorCode: 'OPS_HOST_NOT_FOUND',
    });
  });
});
