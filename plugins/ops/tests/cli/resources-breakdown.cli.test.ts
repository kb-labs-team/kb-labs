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
import resourcesBreakdownCmd from '../../src/cli/commands/resources-breakdown.js';

const TEST_CONFIG = {
  hosts: [
    {
      id: 'prod',
      label: 'Prod',
      ssh: { hostEnv: 'KB_OPS_HOST', userEnv: 'KB_OPS_USER', port: 22, connectTimeoutSec: 5 },
      docker: { discover: true, expected: [] },
      systemd: ['nginx.service'],
      volumes: ['/var/lib/docker/volumes'],
    },
  ],
  buckets: [],
  endpoints: [],
  schedule: { fastCron: '*/5 * * * *', slowCron: '*/30 * * * *', retentionDays: 14 },
};

const REMOTE_JSON = JSON.stringify({
  hostname: 'prod-1',
  uptimeSec: 5000,
  cpu: { cores: 4, load1: 0.5, load5: 0.4, load15: 0.3 },
  memory: { totalBytes: 8_000_000_000, availableBytes: 5_000_000_000, usedBytes: 3_000_000_000, usedPct: 37.5 },
  disk: { mount: '/', totalBytes: 80_000_000_000, usedBytes: 20_000_000_000, usedPct: 25, inodesPct: 8 },
  containers: [],
  volumes: [{ path: '/var/lib/docker/volumes', bytes: 2048 }],
  systemd: [{ unit: 'nginx.service', activeState: 'active', subState: 'running' }],
  rebootRequired: true,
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

describe('ops.resources.breakdown CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-resources-breakdown-report
  it('returns per-host cpu, memory, disk, volumes, systemd, and reboot status', async () => {
    const ctx = makeCtx();
    await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });

    const res = (await resourcesBreakdownCmd.execute(ctx, { flags: { host: 'prod', json: true } })) as {
      exitCode: number;
      result: {
        hosts: Array<{
          hostId: string;
          cpu: { cores: number };
          memory: { usedPct: number };
          disk: { inodesPct: number };
          volumes: Array<{ path: string; bytes: number }>;
          systemd: Array<{ unit: string }>;
          rebootRequired: boolean;
        }>;
      };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.hosts).toHaveLength(1);
    expect(res.result.hosts[0]?.hostId).toBe('prod');
    expect(res.result.hosts[0]?.cpu.cores).toBe(4);
    expect(res.result.hosts[0]?.disk.inodesPct).toBe(8);
    expect(res.result.hosts[0]?.volumes[0]?.bytes).toBe(2048);
    expect(res.result.hosts[0]?.systemd[0]?.unit).toBe('nginx.service');
    expect(res.result.hosts[0]?.rebootRequired).toBe(true);
  });

  // audit: ops-resources-breakdown-empty
  it('returns empty hosts list when no snapshots have been collected', async () => {
    const ctx = makeCtx();
    const res = (await resourcesBreakdownCmd.execute(ctx, { flags: { json: true } })) as {
      exitCode: number;
      result: { hosts: unknown[] };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.hosts).toEqual([]);
  });
});
