import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BaseDocument } from '@kb-labs/sdk';
import {
  ActivityError,
  ActivityService,
  type ActivityContext,
  type ActivityRecord,
} from '../../../../core/platform/src/activity.js';
import { SqliteDocumentDatabase } from '../document-database.js';

const COLLECTION = 'platform_activity_v1';

const projectACtx: ActivityContext = {
  tenantId: 'tenant-local',
  projectId: 'project-a',
  actorId: 'publisher-a',
  actorType: 'machine',
  permissions: ['*'],
};

const projectBCtx: ActivityContext = {
  tenantId: 'tenant-local',
  projectId: 'project-b',
  actorId: 'operator-b',
  actorType: 'human',
  permissions: ['*'],
};

const answererCtx: ActivityContext = {
  tenantId: 'tenant-local',
  projectId: 'project-a',
  actorId: 'cli-operator',
  actorType: 'human',
  permissions: ['activity.read', 'activity.answer'],
};

const unrelatedWithPullCtx: ActivityContext = {
  tenantId: 'tenant-local',
  projectId: 'project-a',
  actorId: 'other-agent',
  actorType: 'machine',
  permissions: ['activity.read', 'activity.update'],
};

const unrelatedReadOnlyCtx: ActivityContext = {
  tenantId: 'tenant-local',
  projectId: 'project-a',
  actorId: 'readonly-agent',
  actorType: 'machine',
  permissions: ['activity.read'],
};

const studioClientCtx: ActivityContext = {
  tenantId: 'tenant-local',
  projectId: 'project-a',
  actorId: 'studio-viewer',
  actorType: 'human',
  localOperator: true,
  permissions: ['activity.read'],
};

const tempDirs: string[] = [];

async function openTempSqlite(prefix: string): Promise<{ dir: string; filename: string; db: SqliteDocumentDatabase }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const filename = join(dir, 'activity.sqlite');
  const db = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
  return { dir, filename, db };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Activity lifecycle and recovery integration (SQLite)', () => {
  // case: S-353.5
  it('isolates direct reads, listings, and child attachment across projects', async () => {
    const { filename, db: firstDb } = await openTempSqlite('kb-activity-s353-5-');
    let db = firstDb;
    try {
      const initial = new ActivityService(db);
      const rootA = await initial.execute(projectACtx, 'activity.create', {
        source: 'cli',
        title: 'Project A Release Root',
        requestKey: 'root-a',
      });
      await initial.execute(projectACtx, 'activity.interaction.open', {
        activityId: rootA.id,
        kind: 'text',
        prompt: 'Project A confirmation',
        inputSchema: { type: 'string' },
        requestKey: 'req-a',
      });

      await db.close();
      db = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
      const service = new ActivityService(db);

      await expect(
        service.execute(projectBCtx, 'activity.read', { id: rootA.id }),
      ).rejects.toMatchObject({ name: 'ActivityError', code: 'NOT_FOUND' });

      const liveB = await service.execute(projectBCtx, 'activity.snapshot', { view: 'live' });
      const historyB = await service.execute(projectBCtx, 'activity.snapshot', { view: 'history' });
      const inboxB = await service.execute(projectBCtx, 'activity.snapshot', { view: 'inbox' });
      expect(liveB.records).toEqual([]);
      expect(historyB.records).toEqual([]);
      expect(inboxB.records).toEqual([]);

      let attachError: unknown;
      try {
        await service.execute(projectBCtx, 'activity.create', {
          source: 'cli',
          title: 'Cross-project Child',
          parentId: rootA.id,
          requestKey: 'child-from-b',
        });
      } catch (error) {
        attachError = error;
      }
      expect(attachError).toBeInstanceOf(ActivityError);
      expect((attachError as ActivityError).code).toBe('NOT_FOUND');

      const childrenA = await service.execute(projectACtx, 'activity.children', { parentId: rootA.id });
      expect(childrenA.count).toBe(0);
      expect(childrenA.records).toEqual([]);
      const liveBAfter = await service.execute(projectBCtx, 'activity.snapshot', { view: 'live' });
      expect(liveBAfter.records).toEqual([]);
      const liveAAfter = await service.execute(projectACtx, 'activity.snapshot', { view: 'live' });
      expect(liveAAfter.records.map((r) => r.id)).toEqual([rootA.id]);
    } finally {
      await db.close();
    }
  });

  // case: S-353.6
  it('delivers interaction answers only to the owner and keeps answer text out of history and change feeds', async () => {
    const secretAnswer = 'SECRET-ANSWER-7492-DO-NOT-LEAK';
    const { filename, db: firstDb } = await openTempSqlite('kb-activity-s353-6-');
    let db = firstDb;
    try {
      let service = new ActivityService(db);
      const initialSnapshot = await service.execute(projectACtx, 'activity.snapshot', { view: 'history' });
      const root = await service.execute(projectACtx, 'activity.create', {
        source: 'mcp',
        title: 'Release Approval Root',
        requestKey: 'mcp-root',
      });
      await service.execute(projectACtx, 'activity.subscribe', {
        id: root.id,
        requestKey: 'sub-root',
      });
      const request = await service.execute(projectACtx, 'activity.interaction.open', {
        activityId: root.id,
        kind: 'text',
        prompt: 'Provide release confirmation code',
        inputSchema: { type: 'string', minLength: 1 },
        requestKey: 'open-text-req',
      });
      const receipt = await service.execute(answererCtx, 'activity.interaction.answer', {
        id: request.id,
        expectedVersion: request.version,
        answer: secretAnswer,
        requestKey: 'cli-answer',
      });
      expect(receipt.interactionId).toBe(request.id);
      expect(JSON.stringify(receipt)).not.toContain(secretAnswer);

      // Reopen SQLite to prove durability and secured pull isolation after restart.
      await db.close();
      db = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
      service = new ActivityService(db);

      // Unrelated identity with activity.update cannot retrieve another owner's answer.
      const unrelatedPull = await service.execute(unrelatedWithPullCtx, 'activity.interaction.pull', {
        id: request.id,
      });
      expect(unrelatedPull.records).toEqual([]);

      // Unrelated identity without activity.update is rejected.
      await expect(
        service.execute(unrelatedReadOnlyCtx, 'activity.interaction.pull', { id: request.id }),
      ).rejects.toMatchObject({ name: 'ActivityError', code: 'FORBIDDEN' });

      // External publisher retrieves the answer by request ID without an inbound callback.
      const ownerPull = await service.execute(projectACtx, 'activity.interaction.pull', {
        id: request.id,
      });
      expect(ownerPull.records).toHaveLength(1);
      expect(ownerPull.records[0]).toMatchObject({
        id: receipt.id,
        interactionId: request.id,
        answer: secretAnswer,
      });

      // Ordinary reads, history, change feeds, and notifications contain no answer text.
      const readRoot = await service.execute(studioClientCtx, 'activity.read', { id: root.id });
      const readRequest = await service.execute(studioClientCtx, 'activity.read', { id: request.id });
      const history = await service.execute(studioClientCtx, 'activity.snapshot', { view: 'history' });
      const changes = await service.execute(projectACtx, 'activity.changes', { cursor: initialSnapshot.cursor });
      const notifications = await service.execute(projectACtx, 'activity.notifications', {});
      expect(JSON.stringify(readRoot)).not.toContain(secretAnswer);
      expect(JSON.stringify(readRequest)).not.toContain(secretAnswer);
      expect(JSON.stringify(history)).not.toContain(secretAnswer);
      expect(JSON.stringify(changes)).not.toContain(secretAnswer);
      expect(JSON.stringify(notifications)).not.toContain(secretAnswer);

      // Acknowledge removes the answer payload from the durable SQLite store.
      await service.execute(projectACtx, 'activity.interaction.acknowledge', {
        id: request.id,
        outcome: 'acknowledged',
        requestKey: 'ack-answer',
      });
      const afterAck = await service.execute(projectACtx, 'activity.interaction.pull', { id: request.id });
      expect(afterAck.records).toEqual([]);

      const rawRows = await db.find<BaseDocument & { category: string; value: unknown }>(COLLECTION, {});
      expect(JSON.stringify(rawRows)).not.toContain(secretAnswer);
    } finally {
      await db.close();
    }
  });

  // case: S-356.3
  it('preserves completed work across restart and returns RESYNC_REQUIRED for an expired cursor', async () => {
    let nowMs = Date.parse('2026-12-01T10:00:00.000Z');
    const clock = () => nowMs;
    const { filename, db: firstDb } = await openTempSqlite('kb-activity-s356-3-');
    let db = firstDb;
    try {
      const initialService = new ActivityService(db, { now: clock, retentionDays: 7 });
      const oldRoot = await initialService.execute(projectACtx, 'activity.create', {
        source: 'cli',
        title: 'Old Completed Release',
        requestKey: 'old-root',
      });
      const expiredCursor = (await initialService.execute(projectACtx, 'activity.snapshot', { view: 'live' })).cursor;
      await initialService.execute(projectACtx, 'activity.update', {
        id: oldRoot.id,
        expectedVersion: 1,
        patch: { status: 'completed', outcome: 'success' },
        requestKey: 'old-done',
      });

      // Advance 10 days so oldRoot is eligible for cleanup, then record recent completed work.
      nowMs += 10 * 86_400_000;
      const recent = await initialService.execute(projectACtx, 'activity.create', {
        source: 'cli',
        title: 'Recent Completed Release',
        requestKey: 'recent-root',
      });
      const waiting = await initialService.execute(projectACtx, 'activity.update', {
        id: recent.id,
        expectedVersion: 1,
        patch: { status: 'waiting', summary: 'Awaiting check' },
        requestKey: 'recent-wait',
      });
      const resumed = await initialService.execute(projectACtx, 'activity.update', {
        id: recent.id,
        expectedVersion: waiting.version,
        patch: { status: 'running', summary: 'Resumed' },
        requestKey: 'recent-resume',
      });
      await initialService.execute(projectACtx, 'activity.update', {
        id: recent.id,
        expectedVersion: resumed.version,
        patch: { status: 'completed', outcome: 'success', summary: 'Finished cleanly' },
        requestKey: 'recent-done',
      });

      const cleanup = await initialService.execute(projectACtx, 'activity.cleanup', {
        requestKey: 'cleanup-expired',
      });
      expect(cleanup.removed).toBe(1);

      // Simulate platform restart by closing and reopening SQLite from disk.
      await db.close();
      db = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
      const cliService = new ActivityService(db, { now: clock, retentionDays: 7 });
      const studioService = new ActivityService(db, { now: clock, retentionDays: 7 });

      const cliHistory = await cliService.execute(projectACtx, 'activity.snapshot', { view: 'history' });
      const studioDetail = await studioService.execute(studioClientCtx, 'activity.read', { id: recent.id });
      expect(cliHistory.records.map((r) => r.id)).toEqual([recent.id]);
      expect(studioDetail.record).toMatchObject({
        id: recent.id,
        status: 'completed',
        outcome: 'success',
        summary: 'Finished cleanly',
      });

      // Expired cursor returns explicit resync instruction.
      let resyncError: unknown;
      try {
        await cliService.execute(projectACtx, 'activity.changes', { cursor: expiredCursor });
      } catch (error) {
        resyncError = error;
      }
      expect(resyncError).toBeInstanceOf(ActivityError);
      expect((resyncError as ActivityError).code).toBe('RESYNC_REQUIRED');
      expect((resyncError as ActivityError).hint.toLowerCase()).toContain('fresh snapshot');

      // Rebuilding from a fresh snapshot yields a working cursor.
      const freshSnapshot = await cliService.execute(projectACtx, 'activity.snapshot', { view: 'history' });
      expect(freshSnapshot.records.map((r) => r.id)).toEqual([recent.id]);
      const changes = await cliService.execute(projectACtx, 'activity.changes', { cursor: freshSnapshot.cursor });
      expect(changes.transitions).toEqual([]);
      expect(changes.more).toBe(false);
    } finally {
      await db.close();
    }
  });

  // case: S-356.4
  it('marks silent running work as stale without failing it and clears staleness on update', async () => {
    let nowMs = Date.parse('2026-12-01T12:00:00.000Z');
    const clock = () => nowMs;
    const { filename, db: firstDb } = await openTempSqlite('kb-activity-s356-4-');
    let db = firstDb;
    try {
      let service = new ActivityService(db, { now: clock });
      const created = await service.execute(projectACtx, 'activity.create', {
        source: 'external-agent',
        title: 'Long-running Build',
        freshnessInterval: 5000,
        requestKey: 'build-start',
      });
      const baselineCursor = (await service.execute(projectACtx, 'activity.snapshot', { view: 'live' })).cursor;
      const lastUpdate = await service.execute(projectACtx, 'activity.update', {
        id: created.id,
        expectedVersion: 1,
        patch: { progress: { completed: 2, total: 5, message: 'Compiling modules' } },
        requestKey: 'build-progress',
      });
      const lastUpdatedAt = lastUpdate.updatedAt;

      // Just before freshness threshold: not stale.
      nowMs += 4999;
      const freshRead = await service.execute(studioClientCtx, 'activity.read', { id: created.id });
      expect(freshRead.record).toMatchObject({ status: 'running', stale: false, updatedAt: lastUpdatedAt });

      // Past freshness threshold across SQLite reopen: stale without failure or extra transitions.
      nowMs += 1001;
      await db.close();
      db = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
      service = new ActivityService(db, { now: clock });

      const staleRead = await service.execute(studioClientCtx, 'activity.read', { id: created.id });
      expect(staleRead.record).toMatchObject({
        id: created.id,
        status: 'running',
        version: lastUpdate.version,
        updatedAt: lastUpdatedAt,
        stale: true,
        progress: { completed: 2, total: 5, message: 'Compiling modules' },
      });
      const staleLive = await service.execute(studioClientCtx, 'activity.snapshot', { view: 'live' });
      expect(staleLive.records).toHaveLength(1);
      expect(staleLive.records[0]).toMatchObject({ id: created.id, status: 'running', stale: true });

      const silenceChanges = await service.execute(projectACtx, 'activity.changes', { cursor: baselineCursor });
      expect(silenceChanges.transitions).toHaveLength(1);
      expect(silenceChanges.transitions[0]?.type).toBe('activity.updated');

      // Authoritative progress update clears stale warning while staying running.
      const recovered = await service.execute(projectACtx, 'activity.update', {
        id: created.id,
        expectedVersion: lastUpdate.version,
        patch: { progress: { completed: 4, total: 5, message: 'Reconnected' } },
        requestKey: 'build-reconnected',
      });
      expect((await service.execute(studioClientCtx, 'activity.read', { id: created.id })).record).toMatchObject({
        status: 'running',
        stale: false,
        version: recovered.version,
      });

      // Silence again, then completion clears stale warning permanently.
      nowMs += 6000;
      expect(((await service.execute(studioClientCtx, 'activity.read', { id: created.id })).record as ActivityRecord).stale).toBe(true);
      await service.execute(projectACtx, 'activity.update', {
        id: created.id,
        expectedVersion: recovered.version,
        patch: { status: 'completed', outcome: 'success' },
        requestKey: 'build-complete',
      });
      const completedRead = await service.execute(studioClientCtx, 'activity.read', { id: created.id });
      expect(completedRead.record).toMatchObject({ status: 'completed', stale: false });
      expect((await service.execute(studioClientCtx, 'activity.snapshot', { view: 'live' })).records).toEqual([]);
      expect((await service.execute(studioClientCtx, 'activity.snapshot', { view: 'history' })).records.map((r) => r.id)).toEqual([created.id]);
    } finally {
      await db.close();
    }
  });

  // case: S-356.5
  it('rejects another project change cursor and hides its titles, events, and pending requests', async () => {
    const { db } = await openTempSqlite('kb-activity-s356-5-');
    try {
      const service = new ActivityService(db);
      const actA = await service.execute(projectACtx, 'activity.create', {
        source: 'cli',
        title: 'Alpha Secret Release',
        requestKey: 'alpha-create',
      });
      await service.execute(projectACtx, 'activity.interaction.open', {
        activityId: actA.id,
        kind: 'text',
        prompt: 'Alpha secret approval',
        inputSchema: { type: 'string' },
        requestKey: 'alpha-req',
      });
      const cursorA = (await service.execute(projectACtx, 'activity.snapshot', { view: 'live' })).cursor;
      await service.execute(projectACtx, 'activity.event.publish', {
        source: 'cli',
        type: 'release.note',
        summary: 'Alpha event detail',
        activityId: actA.id,
        requestKey: 'alpha-evt',
      });

      // Project B submits A's cursor: rejected with RESYNC_REQUIRED, zero data leaked.
      await expect(
        service.execute(projectBCtx, 'activity.changes', { cursor: cursorA }),
      ).rejects.toMatchObject({ name: 'ActivityError', code: 'RESYNC_REQUIRED' });

      // Title searches across live, history, and inbox in B return nothing from A.
      for (const view of ['live', 'history', 'inbox'] as const) {
        const result = await service.execute(projectBCtx, 'activity.snapshot', {
          view,
          filters: { title: 'Alpha Secret Release' },
        });
        expect(result.records).toEqual([]);
      }
      const partialSearch = await service.execute(projectBCtx, 'activity.snapshot', {
        view: 'live',
        filters: { title: 'Alpha' },
      });
      expect(partialSearch.records).toEqual([]);

      // Project B obtains its own scoped cursor and observes only its own activity.
      const snapshotB = await service.execute(projectBCtx, 'activity.snapshot', { view: 'live' });
      const actB = await service.execute(projectBCtx, 'activity.create', {
        source: 'cli',
        title: 'Beta Release',
        requestKey: 'beta-create',
      });
      const changesB = await service.execute(projectBCtx, 'activity.changes', { cursor: snapshotB.cursor });
      expect(changesB.transitions.map((t) => t.recordId)).toEqual([actB.id]);
    } finally {
      await db.close();
    }
  });
});
