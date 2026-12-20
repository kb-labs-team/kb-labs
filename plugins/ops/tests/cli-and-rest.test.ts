import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInMemoryOpsDb } from './helpers/in-memory-db.js';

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
import statusCmd from '../src/cli/commands/status.js';
import diagnoseCmd from '../src/cli/commands/diagnose.js';
import containerInspectCmd from '../src/cli/commands/container-inspect.js';
import overviewHandler from '../src/rest/handlers/overview-handler.js';
import attentionHandler from '../src/rest/handlers/attention-handler.js';
import collectHandler from '../src/rest/handlers/collect-handler.js';
import fastCollectJob from '../src/jobs/fast-collect.js';
import slowCollectJob from '../src/jobs/slow-collect.js';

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

function makeCtx(shellStdout: string, fetchStatus = 200) {
  return {
    host: 'cli',
    api: {
      shell: {
        exec: vi.fn().mockResolvedValue({ code: 0, stdout: shellStdout, stderr: '', ok: true }),
      },
    },
    runtime: {
      fetch: vi.fn().mockResolvedValue(new Response('ok', { status: fetchStatus })),
    },
    platform: {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      notifier: { notify: vi.fn().mockResolvedValue(undefined) },
    },
  } as unknown as PluginContextV3;
}

const REMOTE_JSON = JSON.stringify({
  hostname: 'prod-1',
  uptimeSec: 5000,
  cpu: { cores: 2, load1: 0.2, load5: 0.2, load15: 0.2, userPct: 5, sysPct: 1, iowaitPct: 0, stealPct: 0, idlePct: 94 },
  memory: { totalBytes: 4_000_000_000, availableBytes: 3_000_000_000, usedBytes: 1_000_000_000, usedPct: 25 },
  disk: { mount: '/', totalBytes: 40_000_000_000, usedBytes: 10_000_000_000, usedPct: 25, inodesPct: 5 },
  containers: [
    {
      name: 'api',
      runtime: 'root',
      state: 'running',
      status: 'Up 1d (healthy)',
      health: 'healthy',
      healthLogs: [{ exitCode: 0, output: 'ok', end: '2026-12-20T01:00:00Z' }],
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
    lastExitAt: new Date().toISOString(),
    exitCode: 0,
    journalTail: [],
    resticSnapshots: [],
  },
});

describe('@kb-labs/ops CLI, REST, and cron jobs', () => {
  beforeEach(() => {
    const db = createInMemoryOpsDb();
    sdkMocks.useConfig.mockResolvedValue(TEST_CONFIG);
    sdkMocks.useEnv.mockImplementation((k: string) =>
      k === 'KB_OPS_HOST' ? '203.0.113.1' : k === 'KB_OPS_USER' ? 'observer' : undefined,
    );
    sdkMocks.useDocumentDatabase.mockReturnValue(db);
    sdkMocks.useActivity.mockReturnValue({ publishEvent: vi.fn().mockResolvedValue(undefined) });
  });

  // case: S-379.5
  it('runs cron jobs, serves status/diagnose CLI JSON, and populates REST overview & attention', async () => {
    const ctx = makeCtx(REMOTE_JSON);
    const fastRes = await fastCollectJob.execute(ctx, {} as never);
    expect(fastRes).toMatchObject({ ok: true, hostsCollected: 1 });

    const slowRes = await slowCollectJob.execute(ctx, {} as never);
    expect(slowRes).toMatchObject({ ok: true });

    const status = await statusCmd.execute(ctx as never, { flags: { json: true } }) as { exitCode: number; result: unknown };
    expect(status.exitCode).toBe(0);
    expect(status.result).toMatchObject({ overall: 'ok' });

    const diag = await diagnoseCmd.execute(ctx as never, { flags: { json: true } }) as { exitCode: number; result: unknown };
    expect(diag.exitCode).toBe(0);
    expect(diag.result).toMatchObject({ overall: 'ok', anomalies: [] });

    const overview = await overviewHandler.execute(ctx, { query: {}, body: undefined, params: {} } as never);
    expect(overview).toMatchObject({ overall: 'ok', containers: { total: 1, healthy: 1 } });

    const attention = await attentionHandler.execute(ctx, { query: {}, body: undefined, params: {} } as never);
    expect(attention).toMatchObject({ overall: 'ok', activeIncidents: 0, label: null });

    const inspected = await containerInspectCmd.execute(ctx as never, {
      flags: { host: 'prod', name: 'api', json: true },
    }) as { exitCode: number; result: unknown };
    expect(inspected.exitCode).toBe(0);
    expect(inspected.result).toMatchObject({ container: { name: 'api', imageDigest: 'sha256:111' } });
  });

  // case: S-379.8
  it('POST /collect triggers collection and returns updated summary', async () => {
    const ctx = makeCtx(REMOTE_JSON, 503);
    const res = await collectHandler.execute(ctx, { query: {}, body: { mode: 'fast' }, params: {} } as never);
    expect(res).toMatchObject({ overall: 'critical' });
    const attention = await attentionHandler.execute(ctx, { query: {}, body: undefined, params: {} } as never);
    expect(attention).toMatchObject({ activeIncidents: 1 });
    expect((attention as { label: string | null }).label).toContain('1');
  });
});
