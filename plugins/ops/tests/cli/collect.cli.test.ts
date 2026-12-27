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

const TEST_CONFIG = {
  hosts: [
    {
      id: 'prod',
      label: 'Prod',
      ssh: { hostEnv: 'KB_OPS_HOST', userEnv: 'KB_OPS_USER', port: 22, connectTimeoutSec: 5 },
      docker: { discover: true, expected: ['api'] },
      systemd: ['nginx.service'],
      volumes: ['/var/lib/docker/volumes'],
      backup: { systemdService: 'backup.service' },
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
  volumes: [{ path: '/var/lib/docker/volumes', bytes: 1000 }],
  systemd: [{ unit: 'nginx.service', activeState: 'active', subState: 'running' }],
  backup: {
    service: 'backup.service',
    activeState: 'inactive',
    subState: 'dead',
    result: 'success',
    lastExitAt: '2026-01-01T00:00:00.000Z',
    exitCode: 0,
    journalTail: [],
    resticSnapshots: [],
  },
});

function makeCtx() {
  const exec = vi.fn().mockResolvedValue({ code: 0, stdout: REMOTE_JSON, stderr: '', ok: true });
  const fetchFn = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
  const ctx = {
    host: 'cli',
    api: { shell: { exec } },
    runtime: { fetch: fetchFn },
    platform: {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      notifier: { notify: vi.fn().mockResolvedValue(undefined) },
    },
  } as unknown as PluginContextV3;
  return { ctx, exec, fetchFn };
}

describe('ops.collect CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-collect-fast-default
  it('runs fast collection by default and probes configured endpoints', async () => {
    const { ctx, exec, fetchFn } = makeCtx();
    const res = (await collectCmd.execute(ctx, { flags: { json: true } })) as {
      exitCode: number;
      result: { mode: string; hostSnapshots: unknown[]; endpointProbes: unknown[] };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.mode).toBe('fast');
    expect(exec).toHaveBeenCalledOnce();
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  // audit: ops-collect-invalid-mode
  it('rejects invalid --mode values with OPS_INVALID_INPUT', async () => {
    const { ctx, exec } = makeCtx();
    const res = (await collectCmd.execute(ctx, { flags: { mode: 'turbo', json: true } })) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('OPS_INVALID_INPUT');
    expect(exec).not.toHaveBeenCalled();
  });

  // audit: ops-collect-slow-mode
  it('supports --mode slow and forwards SSH overrides', async () => {
    const { ctx, exec } = makeCtx();
    const res = (await collectCmd.execute(ctx, {
      flags: { mode: 'slow', 'ssh-host': '198.51.100.7', 'ssh-user': 'ops', json: true },
    })) as { exitCode: number; result: { mode: string } };

    expect(res.exitCode).toBe(0);
    expect(res.result.mode).toBe('slow');
    const [, sshArgs] = exec.mock.calls[0] as [string, string[]];
    expect(sshArgs.some((arg) => arg.includes('ops@198.51.100.7'))).toBe(true);
  });

  // audit: ops-collect-unknown-host
  it('returns OPS_HOST_NOT_FOUND when --host does not match config', async () => {
    const { ctx } = makeCtx();
    const res = (await collectCmd.execute(ctx, { flags: { host: 'ghost', json: true } })) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.error.code).toBe('OPS_HOST_NOT_FOUND');
  });
});
