import { describe, expect, it, vi } from 'vitest';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { COLLECTIONS, type OpsAnomaly, type OpsIncident } from '../src/contracts/models.js';
import { reconcileIncidentsAndNotify } from '../src/core/diagnostics.js';
import {
  enqueueOpsDomainEvent,
  flushOpsEventOutbox,
  type OpsOutboxEntry,
} from '../src/core/event-outbox.js';

async function setupDb(): Promise<InMemoryDocumentDatabase> {
  const db = new InMemoryDocumentDatabase();
  await db.ensureCollection(COLLECTIONS.incidents, {
    indexes: [{ path: 'entityId' }, { path: 'status' }, { path: 'openedAt' }],
  });
  await db.ensureCollection(COLLECTIONS.eventOutbox, {
    indexes: [{ path: 'requestKey', unique: true }, { path: ['status', 'createdAt'] }],
  });
  return db;
}

describe('ops transactional domain event outbox', () => {
  it('commits incident and outbox entry atomically and rolls back both when transaction throws', async () => {
    const db = await setupDb();
    const nowIso = '2026-12-28T00:00:00.000Z';

    await expect(
      db.transaction(async (tx) => {
        const incident = await tx.insertOne<OpsIncident>(COLLECTIONS.incidents, {
          entityId: 'container:prod:worker',
          severity: 'critical',
          kind: 'container.unhealthy',
          summary: 'Container "worker" is unhealthy',
          evidence: { restartCount: 5 },
          nextTools: [],
          status: 'open',
          openedAt: nowIso,
          lastSeenAt: nowIso,
        });
        await enqueueOpsDomainEvent(tx, {
          requestKey: `ops:open:container:prod:worker:${nowIso}`,
          type: 'ops.incident.opened',
          version: 1,
          subject: 'container:prod:worker',
          data: {
            requestKey: `ops:open:container:prod:worker:${nowIso}`,
            entityId: 'container:prod:worker',
            incidentId: incident.id,
            severity: 'critical',
            kind: 'container.unhealthy',
            summary: 'Container "worker" is unhealthy',
          },
        });
        throw new Error('simulated crash before commit');
      }),
    ).rejects.toThrow('simulated crash before commit');

    expect(await db.find<OpsIncident>(COLLECTIONS.incidents, {})).toHaveLength(0);
    expect(await db.find<OpsOutboxEntry>(COLLECTIONS.eventOutbox, {})).toHaveLength(0);
  });

  it('keeps outbox entry pending across transient publisher failures and acknowledges on retry', async () => {
    const db = await setupDb();
    const anomaly: OpsAnomaly = {
      entityId: 'host:prod:disk',
      severity: 'warn',
      kind: 'host.disk_high',
      summary: 'Disk usage on "prod" is 85%',
      evidence: { usedPct: 85 },
      nextTools: [],
    };
    const t1 = new Date('2026-12-28T01:00:00.000Z');

    await reconcileIncidentsAndNotify([anomaly], db, {}, t1);

    // Incident and pending outbox entry are both persisted.
    const incidents = await db.find<OpsIncident>(COLLECTIONS.incidents, {});
    expect(incidents).toHaveLength(1);
    const pendingBefore = await db.find<OpsOutboxEntry>(COLLECTIONS.eventOutbox, {
      status: { $eq: 'pending' },
    });
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0]?.type).toBe('ops.incident.opened');
    expect(pendingBefore[0]?.attempts).toBe(0);

    // First relay attempt fails transiently.
    const failingPublisher = vi.fn().mockRejectedValueOnce(new Error('event bus timeout'));
    const firstFlush = await flushOpsEventOutbox(db, failingPublisher, {
      now: new Date('2026-12-28T01:00:05.000Z'),
    });
    expect(firstFlush).toEqual({ processed: 1, acknowledged: 0, duplicates: 0, failed: 1 });

    const afterFail = await db.find<OpsOutboxEntry>(COLLECTIONS.eventOutbox, {});
    expect(afterFail[0]?.status).toBe('pending');
    expect(afterFail[0]?.attempts).toBe(1);
    expect(afterFail[0]?.lastError).toBe('event bus timeout');

    // Retry succeeds and marks entry acknowledged exactly once.
    const succeedingPublisher = vi.fn().mockResolvedValueOnce({ status: 'published' });
    const retryTime = new Date('2026-12-28T01:00:15.000Z');
    const secondFlush = await flushOpsEventOutbox(db, succeedingPublisher, { now: retryTime });
    expect(secondFlush).toEqual({ processed: 1, acknowledged: 1, duplicates: 0, failed: 0 });
    expect(succeedingPublisher).toHaveBeenCalledTimes(1);
    expect(succeedingPublisher).toHaveBeenCalledWith({
      type: 'ops.incident.opened',
      version: 1,
      requestKey: `ops:open:host:prod:disk:${t1.toISOString()}`,
      subject: 'host:prod:disk',
      data: expect.objectContaining({
        entityId: 'host:prod:disk',
        incidentId: incidents[0]?.id,
        severity: 'warn',
      }),
    });

    const afterSuccess = await db.find<OpsOutboxEntry>(COLLECTIONS.eventOutbox, {});
    expect(afterSuccess[0]?.status).toBe('acknowledged');
    expect(afterSuccess[0]?.attempts).toBe(2);
    expect(afterSuccess[0]?.lastError).toBeUndefined();
    expect(afterSuccess[0]?.acknowledgedAt).toBe(retryTime.toISOString());

    // Subsequent flush does not re-deliver acknowledged entries.
    const thirdFlush = await flushOpsEventOutbox(db, succeedingPublisher);
    expect(thirdFlush).toEqual({ processed: 0, acknowledged: 0, duplicates: 0, failed: 0 });
    expect(succeedingPublisher).toHaveBeenCalledTimes(1);
  });

  it('acknowledges entries cleanly when publisher returns duplicate without re-emitting', async () => {
    const db = await setupDb();
    const requestKey = 'ops:open:endpoint:api:2026-12-28T02:00:00.000Z';

    await enqueueOpsDomainEvent(db, {
      requestKey,
      type: 'ops.incident.opened',
      version: 1,
      subject: 'endpoint:api',
      data: {
        requestKey,
        entityId: 'endpoint:api',
        severity: 'critical',
        kind: 'endpoint.down',
        summary: 'Endpoint "api" failed (503)',
      },
    });

    // Duplicate enqueue with the same requestKey is a no-op.
    await enqueueOpsDomainEvent(db, {
      requestKey,
      type: 'ops.incident.opened',
      version: 1,
      subject: 'endpoint:api',
      data: {
        requestKey,
        entityId: 'endpoint:api',
        severity: 'critical',
        kind: 'endpoint.down',
        summary: 'Endpoint "api" failed (503)',
      },
    });
    expect(await db.find<OpsOutboxEntry>(COLLECTIONS.eventOutbox, {})).toHaveLength(1);

    const publisher = vi.fn().mockResolvedValueOnce({ status: 'duplicate' });
    const result = await flushOpsEventOutbox(db, publisher, {
      now: new Date('2026-12-28T02:00:05.000Z'),
    });

    expect(result).toEqual({ processed: 1, acknowledged: 1, duplicates: 1, failed: 0 });
    expect(publisher).toHaveBeenCalledTimes(1);
    const entries = await db.find<OpsOutboxEntry>(COLLECTIONS.eventOutbox, {});
    expect(entries[0]?.status).toBe('acknowledged');
    expect(entries[0]?.attempts).toBe(1);
  });

  it('commits incident and outbox entry even when Activity projection fails', async () => {
    const db = await setupDb();
    const anomaly: OpsAnomaly = {
      entityId: 'container:prod:db',
      severity: 'critical',
      kind: 'container.stopped',
      summary: 'Container "db" is exited',
      evidence: { exitCode: 137 },
      nextTools: [],
    };
    const t1 = new Date('2026-12-28T03:00:00.000Z');
    const failingActivity = vi.fn().mockRejectedValue(new Error('activity service down'));

    const res = await reconcileIncidentsAndNotify(
      [anomaly],
      db,
      { publishEvent: failingActivity },
      t1,
    );

    expect(res.opened).toBe(1);
    expect(failingActivity).toHaveBeenCalledTimes(1);
    expect(await db.find<OpsIncident>(COLLECTIONS.incidents, {})).toHaveLength(1);
    const outbox = await db.find<OpsOutboxEntry>(COLLECTIONS.eventOutbox, {
      status: { $eq: 'pending' },
    });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.type).toBe('ops.incident.opened');
  });
});
