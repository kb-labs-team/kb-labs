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
import containerLogsCmd from '../../src/cli/commands/container-logs.js';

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

function makeCtx(stdout: string, ok = true, code = 0, stderr = '') {
  const exec = vi.fn().mockResolvedValue({ code, stdout, stderr, ok });
  const ctx = {
    host: 'cli',
    api: { shell: { exec } },
    runtime: { fetch: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })) },
    platform: {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      notifier: { notify: vi.fn().mockResolvedValue(undefined) },
    },
  } as unknown as PluginContextV3;
  return { ctx, exec };
}

describe('ops.container.logs CLI', () => {
  beforeEach(() => {
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.10' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(createInMemoryOpsDb());
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // audit: ops-container-logs-missing-name
  it('returns OPS_INVALID_INPUT when --name is omitted', async () => {
    const { ctx, exec } = makeCtx('');
    const res = (await containerLogsCmd.execute(ctx, { flags: { json: true } })) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.error.code).toBe('OPS_INVALID_INPUT');
    expect(exec).not.toHaveBeenCalled();
  });

  // audit: ops-container-logs-redact-and-grep
  it('redacts secrets and filters lines using --grep, --tail, and --since', async () => {
    const secretVal = ['synthetic', 'demo', 'value', '123456'].join('-');
    const rawLogs = [
      '2026-01-01T00:00:01Z INFO started',
      `2026-01-01T00:00:02Z ERROR Authorization: Bearer ${secretVal}`,
      '2026-01-01T00:00:03Z DEBUG heartbeat',
    ].join('\n');
    const { ctx, exec } = makeCtx(rawLogs);

    const res = (await containerLogsCmd.execute(ctx, {
      flags: { name: 'api', tail: 50, since: '1h', grep: 'ERROR', json: true },
    })) as {
      exitCode: number;
      result: { container: string; tail: number; since: string; grep: string; lines: string[]; raw: string };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.container).toBe('api');
    expect(res.result.tail).toBe(50);
    expect(res.result.since).toBe('1h');
    expect(res.result.lines).toHaveLength(1);
    expect(res.result.raw).toContain('[REDACTED]');
    expect(res.result.raw).not.toContain(secretVal);
    expect(exec).toHaveBeenCalledOnce();
  });

  // audit: ops-container-logs-ssh-failure
  it('returns OPS_SSH_FAILED when ssh command fails', async () => {
    const { ctx } = makeCtx('', false, 255, 'Permission denied');
    const res = (await containerLogsCmd.execute(ctx, { flags: { name: 'api', json: true } })) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.error.code).toBe('OPS_SSH_FAILED');
  });
});
