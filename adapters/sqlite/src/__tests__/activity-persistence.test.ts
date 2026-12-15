import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ActivityService, type ActivityContext } from '../../../../core/platform/src/activity.js';
import { SqliteDocumentDatabase } from '../document-database.js';

const context: ActivityContext = { tenantId: 'tenant', projectId: 'project', actorId: 'owner', actorType: 'machine', permissions: ['*'] };

// case: S-356.3
it('persists activities and cursors across SQLite reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-activity-'));
  const filename = join(dir, 'activity.sqlite');
  let db = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
  try {
    let service = new ActivityService(db);
    const record = await service.execute(context, 'activity.create', { source: 'test', title: 'Run', requestKey: 'create' });
    const snapshot = await service.execute(context, 'activity.snapshot', { view: 'live' });
    await service.execute(context, 'activity.update', { id: record.id, expectedVersion: 1, patch: { status: 'completed' }, requestKey: 'done' });
    await db.close();
    db = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
    service = new ActivityService(db);
    expect((await service.execute(context, 'activity.read', { id: record.id })).record).toMatchObject({ status: 'completed', version: 2 });
    const changes = await service.execute(context, 'activity.changes', { cursor: snapshot.cursor });
    expect(changes.transitions[0]).toMatchObject({ type: 'activity.completed', data: { id: record.id, removed: true } });
    expect((await service.execute(context, 'activity.create', { source: 'test', title: 'Run', requestKey: 'create' })).id).toBe(record.id);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// case: S-355.2
it('serializes competing answers from independent service instances', async () => {
  const db = new SqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
  try {
    const first = new ActivityService(db);
    const second = new ActivityService(db);
    const root = await first.execute(context, 'activity.create', { source: 'test', title: 'Run', requestKey: 'root' });
    const request = await first.execute(context, 'activity.interaction.open', {
      activityId: root.id, kind: 'text', prompt: 'Input', inputSchema: { type: 'string' }, requestKey: 'open',
    });
    const results = await Promise.allSettled([
      first.execute(context, 'activity.interaction.answer', { id: request.id, expectedVersion: 1, answer: 'one', requestKey: 'one' }),
      second.execute(context, 'activity.interaction.answer', { id: request.id, expectedVersion: 1, answer: 'two', requestKey: 'two' }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((await first.execute(context, 'activity.interaction.pull', { id: request.id })).records).toHaveLength(1);
  } finally { await db.close(); }
});
