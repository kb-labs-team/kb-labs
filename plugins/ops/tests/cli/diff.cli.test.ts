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
import diffCmd from '../../src/cli/commands/diff.js';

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

function makeSnapshot(digest: string, restartCount: number) {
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
        status: 'Up 1d (healthy)',
        health: 'healthy',
        healthLogs: [],
        restartCount,
        oomKilled: false,
        exitCode: 0,
        image: 'api:1',
        imageDigest: digest,
      },
    ],
    volumes: [],
    systemd: [],
  });
}

function makeCtx(exec: ReturnType<typeof vi.fn>): PluginContextV3 {
  return {
    host: 'cli',
    api: { shell: { exec } },
    runtime: { fetch: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })) },
    platform: {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      notifier: { notify: vi.fn().mockResolvedValue(undefined) },
    },
  } as unknown as PluginContextV3;
}

describe('ops.diff CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-diff-empty-single-snapshot
  it('returns empty diffs when fewer than two snapshots exist', async () => {
    const exec = vi.fn().mockResolvedValue({ code: 0, stdout: makeSnapshot('sha256:111', 0), stderr: '', ok: true });
    const ctx = makeCtx(exec);
    await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });

    const res = (await diffCmd.execute(ctx, { flags: { since: '24h', json: true } })) as {
      exitCode: number;
      result: { since: string; diffs: unknown[] };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.since).toBe('24h');
    expect(res.result.diffs).toEqual([]);
  });

  // audit: ops-diff-two-snapshots
  it('computes digest and restart deltas across two snapshots', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-01T10:00:00.000Z'));
      const exec = vi
        .fn()
        .mockResolvedValueOnce({ code: 0, stdout: makeSnapshot('sha256:111', 0), stderr: '', ok: true })
        .mockResolvedValueOnce({ code: 0, stdout: makeSnapshot('sha256:222', 2), stderr: '', ok: true });
      const ctx = makeCtx(exec);
      await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });
      vi.setSystemTime(new Date('2026-06-01T10:15:00.000Z'));
      await collectCmd.execute(ctx, { flags: { mode: 'fast', json: true } });

      const res = (await diffCmd.execute(ctx, { flags: { since: '1h', host: 'prod', json: true } })) as {
        exitCode: number;
        result: {
          since: string;
          diffs: Array<{
            hostId: string;
            containers: {
              added: string[];
              removed: string[];
              changed: Array<{ name: string; imageDigestChanged: boolean; restartDelta: number }>;
            };
          }>;
        };
      };

      expect(res.exitCode).toBe(0);
      expect(res.result.since).toBe('1h');
      expect(res.result.diffs).toHaveLength(1);
      expect(res.result.diffs[0]?.hostId).toBe('prod');
      expect(res.result.diffs[0]?.containers.changed[0]).toMatchObject({
        name: 'api',
        imageDigestChanged: true,
        restartDelta: 2,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
