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
import backupInspectCmd from '../../src/cli/commands/backup-inspect.js';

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
  endpoints: [],
  schedule: { fastCron: '*/5 * * * *', slowCron: '*/30 * * * *', retentionDays: 14 },
};

const REMOTE_JSON = JSON.stringify({
  hostname: 'prod-1',
  uptimeSec: 5000,
  cpu: { cores: 2, load1: 0.2, load5: 0.2, load15: 0.2 },
  memory: { totalBytes: 4_000_000_000, availableBytes: 3_000_000_000, usedBytes: 1_000_000_000, usedPct: 25 },
  disk: { mount: '/', totalBytes: 40_000_000_000, usedBytes: 10_000_000_000, usedPct: 25, inodesPct: 5 },
  containers: [],
  volumes: [],
  systemd: [],
  backup: {
    service: 'backup.service',
    activeState: 'inactive',
    subState: 'dead',
    result: 'success',
    lastExitAt: '2026-01-01T00:00:00.000Z',
    exitCode: 0,
    journalTail: ['snapshot saved'],
    resticSnapshots: [{ id: 'snap1', time: '2026-01-01T00:00:00.000Z', paths: ['/data'] }],
  },
  certs: [{ name: 'example.test', notAfter: '2027-01-01T00:00:00.000Z', daysRemaining: 300 }],
});

function makeCtx(): PluginContextV3 {
  return {
    host: 'cli',
    api: {
      shell: {
        exec: vi.fn().mockResolvedValue({ code: 0, stdout: REMOTE_JSON, stderr: '', ok: true }),
      },
    },
    runtime: {
      fetch: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })),
    },
    platform: {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      notifier: { notify: vi.fn().mockResolvedValue(undefined) },
    },
  } as unknown as PluginContextV3;
}

describe('ops.backup.inspect CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-backup-inspect-report
  it('returns host backup status, journal tail, and restic snapshots after collect', async () => {
    const ctx = makeCtx();
    await collectCmd.execute(ctx, { flags: { mode: 'slow', json: true } });

    const res = (await backupInspectCmd.execute(ctx, { flags: { host: 'prod', json: true } })) as {
      exitCode: number;
      result: {
        hosts: Array<{ hostId: string; backup: { service: string; result: string; journalTail: string[] } | null }>;
        buckets: unknown[];
      };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.hosts).toHaveLength(1);
    expect(res.result.hosts[0]?.hostId).toBe('prod');
    expect(res.result.hosts[0]?.backup?.service).toBe('backup.service');
    expect(res.result.hosts[0]?.backup?.result).toBe('success');
    expect(res.result.hosts[0]?.backup?.journalTail).toContain('snapshot saved');
    expect(res.result.buckets).toEqual([]);
  });

  // audit: ops-backup-inspect-empty
  it('returns null backup when no snapshot has been collected yet', async () => {
    const ctx = makeCtx();
    const res = (await backupInspectCmd.execute(ctx, { flags: { json: true } })) as {
      exitCode: number;
      result: { hosts: Array<{ hostId: string; backup: unknown; collectedAt: string | null }> };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.hosts[0]?.hostId).toBe('prod');
    expect(res.result.hosts[0]?.collectedAt).toBeNull();
    expect(res.result.hosts[0]?.backup).toBeNull();
  });

  // audit: ops-backup-inspect-unknown-bucket
  it('returns OPS_BUCKET_NOT_FOUND for an unknown --bucket flag', async () => {
    const ctx = makeCtx();
    const res = (await backupInspectCmd.execute(ctx, { flags: { bucket: 'missing-bucket', json: true } })) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('OPS_BUCKET_NOT_FOUND');
  });
});
