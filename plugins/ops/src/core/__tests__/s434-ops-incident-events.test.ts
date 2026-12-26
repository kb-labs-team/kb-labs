import { describe, expect, it, vi } from 'vitest';
import type { OpsAnomaly, OpsIncident } from '../../contracts/models.js';
import { reconcileIncidentsAndNotify, type NotificationSink } from '../diagnostics.js';
import { createInMemoryOpsDb } from '../../../tests/helpers/in-memory-db.js';

describe('ops incident event enrichment (S-434.1, S-434.2, S-433.2)', () => {
  // case: S-433.2, S-434.1
  it('emits enriched ops.incident.opened once with deterministic requestKey and suppresses duplicate open ticks', async () => {
    const db = createInMemoryOpsDb();
    const publishEvent = vi.fn<NonNullable<NotificationSink['publishEvent']>>().mockResolvedValue(undefined);
    const notify = vi.fn<NonNullable<NotificationSink['notify']>>().mockResolvedValue(undefined);

    const anomaly: OpsAnomaly = {
      entityId: 'container:prod:api',
      severity: 'warn',
      kind: 'container.restarted',
      summary: 'Container "api" restarted 2 time(s)',
      evidence: { restartDelta: 2, restartCount: 4 },
      nextTools: ['kb ops container inspect --host prod --name api --json'],
    };

    const t1 = new Date('2026-12-26T01:00:00.000Z');
    const first = await reconcileIncidentsAndNotify([anomaly], db, { notify, publishEvent }, t1);
    expect(first.opened).toBe(1);
    expect(first.escalated).toBe(0);
    expect(first.resolved).toBe(0);

    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(publishEvent).toHaveBeenCalledWith({
      type: 'ops.incident.opened',
      summary: anomaly.summary,
      requestKey: `ops:open:${anomaly.entityId}:${t1.toISOString()}`,
      entityId: 'container:prod:api',
      severity: 'warn',
      kind: 'container.restarted',
      evidence: { restartDelta: 2, restartCount: 4 },
    });

    // Duplicate reconcile tick while incident is already open must NOT re-emit ops.incident.opened
    const t2 = new Date('2026-12-26T01:05:00.000Z');
    const second = await reconcileIncidentsAndNotify([anomaly], db, { notify, publishEvent }, t2);
    expect(second.opened).toBe(0);
    expect(second.escalated).toBe(0);
    expect(second.resolved).toBe(0);
    expect(publishEvent).toHaveBeenCalledTimes(1);
  });

  // case: S-434.1, S-434.2
  it('emits enriched ops.incident.escalated and ops.incident.resolved carrying incidentId', async () => {
    const db = createInMemoryOpsDb();
    const publishEvent = vi.fn<NonNullable<NotificationSink['publishEvent']>>().mockResolvedValue(undefined);

    const warnAnomaly: OpsAnomaly = {
      entityId: 'host:prod:disk',
      severity: 'warn',
      kind: 'host.disk_high',
      summary: 'Disk usage on "prod" is 83%',
      evidence: { usedPct: 83 },
      nextTools: ['kb ops resources show --host prod --json'],
    };

    const t1 = new Date('2026-12-26T01:00:00.000Z');
    await reconcileIncidentsAndNotify([warnAnomaly], db, { publishEvent }, t1);

    const openDocs = await db.find<OpsIncident>('incidents', { status: { $eq: 'open' } });
    expect(openDocs).toHaveLength(1);
    const incidentId = openDocs[0]!.id;

    // Escalate warn -> critical
    const critAnomaly: OpsAnomaly = {
      ...warnAnomaly,
      severity: 'critical',
      summary: 'Disk usage on "prod" is 94%',
      evidence: { usedPct: 94 },
    };
    const t2 = new Date('2026-12-26T01:10:00.000Z');
    const esc = await reconcileIncidentsAndNotify([critAnomaly], db, { publishEvent }, t2);
    expect(esc.escalated).toBe(1);
    expect(publishEvent).toHaveBeenNthCalledWith(2, {
      type: 'ops.incident.escalated',
      summary: critAnomaly.summary,
      requestKey: `ops:escalate:${critAnomaly.entityId}:${t2.toISOString()}`,
      entityId: 'host:prod:disk',
      severity: 'critical',
      kind: 'host.disk_high',
      evidence: { usedPct: 94 },
      incidentId,
    });

    // Resolve incident
    const t3 = new Date('2026-12-26T01:20:00.000Z');
    const res = await reconcileIncidentsAndNotify([], db, { publishEvent }, t3);
    expect(res.resolved).toBe(1);
    expect(publishEvent).toHaveBeenNthCalledWith(3, {
      type: 'ops.incident.resolved',
      summary: `Recovered: ${critAnomaly.summary}`,
      requestKey: `ops:resolve:${critAnomaly.entityId}:${t3.toISOString()}`,
      entityId: 'host:prod:disk',
      severity: 'critical',
      kind: 'host.disk_high',
      incidentId,
    });
  });

  // case: S-433.2
  it('produces identical requestKey when invoked deterministically with the same timestamp and entity', async () => {
    const t = new Date('2026-12-26T02:00:00.000Z');
    const anomaly: OpsAnomaly = {
      entityId: 'endpoint:api',
      severity: 'critical',
      kind: 'endpoint.down',
      summary: 'Endpoint "api" failed (503)',
      evidence: { statusCode: 503 },
      nextTools: [],
    };

    const keys: string[] = [];
    for (let i = 0; i < 2; i++) {
      const db = createInMemoryOpsDb();
      await reconcileIncidentsAndNotify(
        [anomaly],
        db,
        {
          publishEvent: async (input) => {
            keys.push(input.requestKey);
          },
        },
        t,
      );
    }

    expect(keys).toEqual([
      'ops:open:endpoint:api:2026-12-26T02:00:00.000Z',
      'ops:open:endpoint:api:2026-12-26T02:00:00.000Z',
    ]);
  });
});
