import { describe, expect, it, vi } from 'vitest';
import type { OpsConfig } from '../src/contracts/config.js';
import type { BucketSample, EndpointProbe, HostSnapshot, OpsIncident } from '../src/contracts/models.js';
import {
  computeBucketForecast,
  computeDiff,
  evaluateAnomalies,
  reconcileIncidentsAndNotify,
} from '../src/core/diagnostics.js';
import { createInMemoryOpsDb } from './helpers/in-memory-db.js';

const BASE_CONFIG: OpsConfig = {
  hosts: [
    {
      id: 'prod',
      label: 'Prod',
      ssh: { hostEnv: 'KB_OPS_HOST', port: 22, connectTimeoutSec: 10, forceCommand: false },
      docker: { discover: true, expected: ['api'], rootless: [] },
      systemd: ['nginx.service'],
      volumes: ['/var/lib/docker/volumes'],
      backup: { systemdService: 'backup.service', journalLines: 20 },
      thresholds: {
        diskWarnPct: 80,
        diskCritPct: 90,
        memWarnPct: 85,
        memCritPct: 95,
        inodeWarnPct: 85,
        backupMaxAgeHours: 26,
        tlsWarnDays: 14,
        tlsCritDays: 5,
      },
    },
  ],
  buckets: [
    {
      id: 'backups',
      label: 'Backups',
      endpoint: 'https://storage.example.test',
      region: 'ru-central1',
      bucket: 'ops-backups',
      accessKeyIdEnv: 'K',
      secretAccessKeyEnv: 'S',
      quotaBytes: 10_000_000_000,
      warnPct: 70,
      critPct: 85,
    },
  ],
  endpoints: [
    {
      id: 'api',
      label: 'API',
      url: 'https://api.example.test/health',
      expectedStatus: [200],
      timeoutMs: 5000,
      checkTls: true,
      tlsWarnDays: 14,
    },
  ],
  schedule: { fastCron: '*/5 * * * *', slowCron: '*/30 * * * *', retentionDays: 14 },
};

function makeSnapshot(overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return {
    id: 'snap-1',
    hostId: 'prod',
    collectedAt: '2026-12-20T01:00:00Z',
    sourceStatus: { source: 'ssh', targetId: 'prod', status: 'ok', checkedAt: '2026-12-20T01:00:00Z' },
    hostname: 'prod-1',
    uptimeSec: 10000,
    cpu: { cores: 2, load1: 0.5, load5: 0.4, load15: 0.3, userPct: 10, sysPct: 2, iowaitPct: 1, stealPct: 0, idlePct: 87 },
    memory: { totalBytes: 4_000_000_000, availableBytes: 2_000_000_000, usedBytes: 2_000_000_000, usedPct: 50 },
    disk: { mount: '/', totalBytes: 40_000_000_000, usedBytes: 20_000_000_000, usedPct: 50, inodesPct: 10 },
    containers: [
      {
        name: 'api',
        runtime: 'root',
        state: 'running',
        status: 'Up 2d (healthy)',
        health: 'healthy',
        healthLogs: [],
        restartCount: 0,
        oomKilled: false,
        exitCode: 0,
        image: 'api:latest',
        imageDigest: 'sha256:aaa',
      },
    ],
    volumes: [{ path: '/var/lib/docker/volumes', bytes: 1_000_000_000 }],
    systemd: [{ unit: 'nginx.service', activeState: 'active', subState: 'running' }],
    ...overrides,
  };
}

describe('@kb-labs/ops diagnostics and incidents', () => {
  // case: S-379.3
  it('computes linear bucket growth forecast from historical samples', () => {
    const samples: BucketSample[] = [
      {
        id: 'b1',
        bucketId: 'backups',
        collectedAt: '2026-12-18T00:00:00Z',
        sourceStatus: { source: 's3', targetId: 'backups', status: 'ok', checkedAt: '2026-12-18T00:00:00Z' },
        usedBytes: 4_000_000_000,
        objectCount: 100,
        multipartUploads: 0,
        multipartBytes: 0,
        versioning: 'Disabled',
        quotaBytes: 10_000_000_000,
        quotaPct: 40,
        thresholdState: 'ok',
      },
      {
        id: 'b2',
        bucketId: 'backups',
        collectedAt: '2026-12-20T00:00:00Z',
        sourceStatus: { source: 's3', targetId: 'backups', status: 'ok', checkedAt: '2026-12-20T00:00:00Z' },
        usedBytes: 5_000_000_000,
        objectCount: 120,
        multipartUploads: 0,
        multipartBytes: 0,
        versioning: 'Disabled',
        quotaBytes: 10_000_000_000,
        quotaPct: 50,
        thresholdState: 'ok',
      },
    ];

    const forecast = computeBucketForecast(samples, 10_000_000_000);
    expect(forecast?.bytesPerDay).toBeCloseTo(500_000_000, -4);
    expect(forecast?.daysToQuota).toBeCloseTo(10, 1);
  });

  // case: S-379.5
  it('detects restarts, OOM, disk, stale backup, bucket threshold, endpoint failure, and TLS expiry with nextTools', () => {
    const prev = makeSnapshot({ collectedAt: '2026-12-19T23:00:00Z' });
    const latest = makeSnapshot({
      disk: { mount: '/', totalBytes: 40_000_000_000, usedBytes: 34_000_000_000, usedPct: 85, inodesPct: 90 },
      containers: [
        {
          name: 'api',
          runtime: 'root',
          state: 'running',
          status: 'Up 10m (unhealthy)',
          health: 'unhealthy',
          healthLogs: [{ exitCode: 1, output: '503', end: '2026-12-20T00:59:00Z' }],
          restartCount: 3,
          oomKilled: true,
          exitCode: 137,
          image: 'api:latest',
          imageDigest: 'sha256:bbb',
        },
      ],
      backup: {
        service: 'backup.service',
        activeState: 'failed',
        subState: 'failed',
        result: 'exit-code',
        lastExitAt: '2026-12-18T10:00:00Z',
        exitCode: 1,
        journalTail: ['Data changed during backup'],
        resticSnapshots: [],
      },
    });
    const bucket: BucketSample = {
      id: 'b2',
      bucketId: 'backups',
      collectedAt: '2026-12-20T01:00:00Z',
      sourceStatus: { source: 's3', targetId: 'backups', status: 'ok', checkedAt: '2026-12-20T01:00:00Z' },
      usedBytes: 8_700_000_000,
      objectCount: 200,
      multipartUploads: 2,
      multipartBytes: 100_000_000,
      versioning: 'Enabled',
      quotaBytes: 10_000_000_000,
      quotaPct: 87,
      thresholdState: 'critical',
    };
    const probe: EndpointProbe = {
      id: 'ep-1',
      endpointId: 'api',
      url: 'https://api.example.test/health',
      checkedAt: '2026-12-20T01:00:00Z',
      sourceStatus: { source: 'https', targetId: 'api', status: 'ok', checkedAt: '2026-12-20T01:00:00Z' },
      ok: false,
      statusCode: 502,
      expectedStatus: [200],
      latencyMs: 1200,
      tlsDaysRemaining: 3,
    };

    const anomalies = evaluateAnomalies({
      config: BASE_CONFIG,
      hostSnapshots: [latest],
      previousSnapshots: [prev],
      bucketSamples: [bucket],
      bucketHistory: new Map([['backups', [bucket]]]),
      endpointProbes: [probe],
      now: new Date('2026-12-20T01:00:00Z'),
    });

    const ids = anomalies.map((a) => a.entityId);
    expect(ids).toContain('container:prod:api');
    expect(ids).toContain('host:prod:disk');
    expect(ids).toContain('backup:prod:backup.service');
    expect(ids).toContain('bucket:backups');
    expect(ids).toContain('endpoint:api');
    expect(ids).toContain('tls:api');

    const apiAnomaly = anomalies.find((a) => a.entityId === 'container:prod:api');
    expect(apiAnomaly?.severity).toBe('critical');
    expect(apiAnomaly?.evidence).toMatchObject({ restartDelta: 3, oomKilled: true, exitCode: 137 });
    expect(apiAnomaly?.nextTools.join(' ')).toContain('kb ops container inspect');
  });

  // case: S-379.6
  it('computes diff across image digests, restarts, and volume sizes', () => {
    const baseline = makeSnapshot({ collectedAt: '2026-12-19T01:00:00Z' });
    const latest = makeSnapshot({
      collectedAt: '2026-12-20T01:00:00Z',
      containers: [
        {
          ...baseline.containers[0]!,
          restartCount: 2,
          imageDigest: 'sha256:bbb',
        },
      ],
      volumes: [{ path: '/var/lib/docker/volumes', bytes: 1_250_000_000 }],
    });

    const diff = computeDiff(latest, baseline, []);
    expect(diff.containers.changed).toEqual([
      expect.objectContaining({
        name: 'api',
        restartDelta: 2,
        imageDigestChanged: true,
        fromDigest: 'sha256:aaa',
        toDigest: 'sha256:bbb',
      }),
    ]);
    expect(diff.volumes[0]).toEqual({
      path: '/var/lib/docker/volumes',
      fromBytes: 1_000_000_000,
      toBytes: 1_250_000_000,
      deltaBytes: 250_000_000,
    });
  });

  // case: S-379.7
  it('deduplicates open incidents and emits notifications only on open and recovery transitions', async () => {
    const db = createInMemoryOpsDb();
    const notify = vi.fn().mockResolvedValue(undefined);
    const publishEvent = vi.fn().mockResolvedValue(undefined);
    const anomaly = {
      entityId: 'container:prod:api',
      severity: 'critical' as const,
      kind: 'container.unhealthy',
      summary: 'Container api is unhealthy',
      evidence: { health: 'unhealthy' },
      nextTools: ['kb ops container inspect --host prod --name api'],
    };

    const now1 = new Date('2026-12-20T01:00:00Z');
    await reconcileIncidentsAndNotify([anomaly], db, { notify, publishEvent }, now1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(publishEvent).toHaveBeenCalledTimes(1);

    // Same anomaly again -> deduplicated (no duplicate notification)
    const now2 = new Date('2026-12-20T01:05:00Z');
    await reconcileIncidentsAndNotify([anomaly], db, { notify, publishEvent }, now2);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(publishEvent).toHaveBeenCalledTimes(1);

    // Resolved -> recovery notification
    const now3 = new Date('2026-12-20T01:10:00Z');
    await reconcileIncidentsAndNotify([], db, { notify, publishEvent }, now3);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(publishEvent).toHaveBeenCalledTimes(2);

    const all = await db.find<OpsIncident>('incidents', {});
    expect(all).toHaveLength(1);
    expect(all[0]?.status).toBe('resolved');
  });

  // case: S-379.5
  it('does not raise backup.failed when systemd Result is null', () => {
    const snap = makeSnapshot({
      backup: {
        service: 'backup.service',
        activeState: 'inactive',
        subState: 'dead',
        result: null as unknown as string,
        journalTail: [],
        resticSnapshots: [],
      },
    });
    const anomalies = evaluateAnomalies({
      config: BASE_CONFIG,
      hostSnapshots: [snap],
      bucketSamples: [],
      endpointProbes: [],
      now: new Date('2026-12-20T01:00:00Z'),
    });
    expect(anomalies.filter((a) => a.kind === 'backup.failed')).toHaveLength(0);
  });

  // case: S-379.7
  it('does not resolve open incidents on uncollected hosts during scoped reconciliation and survives notifier errors', async () => {
    const db = createInMemoryOpsDb();
    const notify = vi.fn().mockRejectedValue(new Error('notifier down'));
    const publishEvent = vi.fn().mockResolvedValue(undefined);

    const anomalyB = {
      entityId: 'container:host-b:worker',
      severity: 'critical' as const,
      kind: 'container.unhealthy',
      summary: 'Worker unhealthy',
      evidence: {},
      nextTools: [],
    };
    const now1 = new Date('2026-12-20T01:00:00Z');
    await reconcileIncidentsAndNotify([anomalyB], db, { notify, publishEvent }, now1);

    // Partial collection for host-a returns zero anomalies for host-a; host-b must stay open.
    const now2 = new Date('2026-12-20T01:05:00Z');
    const res = await reconcileIncidentsAndNotify(
      [],
      db,
      { notify, publishEvent },
      now2,
      { hostIds: new Set(['host-a']) },
    );
    expect(res.resolved).toBe(0);
    expect(res.active).toHaveLength(1);
    expect(res.active[0]?.entityId).toBe('container:host-b:worker');
  });
});
