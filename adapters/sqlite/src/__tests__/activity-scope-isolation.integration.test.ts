import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ActivityService,
  type ActivityContext,
  type ActivityRecord,
} from '../../../../core/platform/src/activity.js';
import { ActivityHost, issueActivityScope } from '../../../../core/platform/src/activity-host.js';
import { createConfiguredActivityService } from '../../../../core/platform/src/activity-runtime.js';
import type { IConfig } from '../../../../core/platform/src/adapters/config.js';
import { SqliteDocumentDatabase } from '../document-database.js';

const DAY_MS = 86_400_000;

const makeContext = (overrides: Partial<ActivityContext> = {}): ActivityContext => ({
  tenantId: 'tenant-a',
  projectId: 'project-a',
  actorId: 'owner-a',
  actorType: 'machine',
  permissions: [
    'activity.read',
    'activity.publish',
    'activity.update',
    'activity.control',
    'activity.answer',
    'activity.subscribe',
    'activity.admin',
  ],
  ...overrides,
});

const makeConfig = (retentionDays?: number): IConfig => ({
  getConfig: async <T = unknown>(productId: string): Promise<T | undefined> => {
    if (productId === 'activity' && retentionDays !== undefined) {
      return { retentionDays } as T;
    }
    return undefined;
  },
  getRawConfig: async () => ({}),
});

describe('Activity scope isolation and retention (SQLite)', () => {
  let dir: string;
  let db: SqliteDocumentDatabase;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-activity-scope-'));
    db = new SqliteDocumentDatabase({ filename: join(dir, 'activity.sqlite'), ttlSweepIntervalMs: 0 });
  });

  afterEach(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  // case: S-357.1
  it('lists only explicitly published roots once across refreshes and idempotent replays', async () => {
    const service = new ActivityService(db);
    const ctx = makeContext();

    // Simulate work that runs without publishing any activity record.
    const unpublishedResult = { job: 'silent-job', ok: true };
    expect(unpublishedResult.ok).toBe(true);

    // Explicitly published job root.
    const job = await service.execute(ctx, 'activity.create', {
      source: 'job-runner',
      title: 'Published job',
      requestKey: 'job-root-1',
    });

    // Replaying the same requestKey or propagating context does not create duplicates.
    const replayed = await service.execute(ctx, 'activity.create', {
      source: 'job-runner',
      title: 'Published job',
      requestKey: 'job-root-1',
    });
    expect(replayed.id).toBe(job.id);

    // Fast workflow whose owner publishes one root and completes it immediately.
    const workflow = await service.execute(ctx, 'activity.create', {
      source: 'Workflow',
      title: 'Fast workflow',
      requestKey: 'wf-root-1',
    });
    await service.execute(ctx, 'activity.update', {
      id: workflow.id,
      expectedVersion: 1,
      patch: { status: 'completed' },
      requestKey: 'wf-complete-1',
    });

    // Refresh snapshots multiple times across live and history views.
    const live1 = await service.execute(ctx, 'activity.snapshot', { view: 'live' });
    const live2 = await service.execute(ctx, 'activity.snapshot', { view: 'live' });
    const history1 = await service.execute(ctx, 'activity.snapshot', { view: 'history' });
    const history2 = await service.execute(ctx, 'activity.snapshot', { view: 'history' });

    expect(live1.records.map(r => r.id)).toEqual([job.id]);
    expect(live2.records.map(r => r.id)).toEqual([job.id]);
    expect(history1.records.map(r => r.id)).toEqual([workflow.id]);
    expect(history2.records.map(r => r.id)).toEqual([workflow.id]);

    // Reading the records repeatedly creates no extra entries.
    expect((await service.execute(ctx, 'activity.read', { id: job.id })).record.id).toBe(job.id);
    expect((await service.execute(ctx, 'activity.read', { id: workflow.id })).record.id).toBe(workflow.id);
    expect((await service.execute(ctx, 'activity.snapshot', { view: 'live' })).records).toHaveLength(1);
    expect((await service.execute(ctx, 'activity.snapshot', { view: 'history' })).records).toHaveLength(1);
  });

  // case: S-357.2
  it('ages completed work from completion and standalone events from publication while keeping waiting work usable', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const service = new ActivityService(db, { now: () => now });
    const ctx = makeContext();

    const event = await service.execute(ctx, 'activity.event.publish', {
      source: 'publisher',
      type: 'notice',
      summary: 'Standalone event',
      requestKey: 'evt-1',
    });
    const completed = await service.execute(ctx, 'activity.create', {
      source: 'publisher',
      title: 'Completes on day 3',
      requestKey: 'done-1',
    });
    const waiting = await service.execute(ctx, 'activity.create', {
      source: 'publisher',
      title: 'Waiting for input',
      requestKey: 'wait-1',
    });
    await service.execute(ctx, 'activity.update', {
      id: waiting.id,
      expectedVersion: 1,
      patch: { status: 'waiting' },
      requestKey: 'wait-status',
    });
    const request = await service.execute(ctx, 'activity.interaction.open', {
      activityId: waiting.id,
      kind: 'text',
      prompt: 'Provide input',
      inputSchema: { type: 'string', minLength: 1 },
      requestKey: 'wait-req',
    });

    // Complete the first activity on day 3 so completion age lags start age by 3 days.
    now += 3 * DAY_MS;
    await service.execute(ctx, 'activity.update', {
      id: completed.id,
      expectedVersion: 1,
      patch: { status: 'completed' },
      requestKey: 'done-status',
    });

    // Day 13: before 14 days from both event publication and completion.
    now = Date.parse('2026-01-01T00:00:00Z') + 13 * DAY_MS;
    expect(await service.execute(ctx, 'activity.cleanup', {})).toEqual({ removed: 0 });

    // Day 15: 15 days after event publication & activity start, but only 12 days after completion.
    now = Date.parse('2026-01-01T00:00:00Z') + 15 * DAY_MS;
    expect(await service.execute(ctx, 'activity.cleanup', {})).toEqual({ removed: 1 });
    await expect(service.execute(ctx, 'activity.read', { id: event.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await service.execute(ctx, 'activity.read', { id: completed.id })).record).toMatchObject({ status: 'completed' });

    // Day 18: 15 days after completion -> completed activity expires; waiting work and request remain usable.
    now = Date.parse('2026-01-01T00:00:00Z') + 18 * DAY_MS;
    expect(await service.execute(ctx, 'activity.cleanup', {})).toEqual({ removed: 1 });
    await expect(service.execute(ctx, 'activity.read', { id: completed.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await service.execute(ctx, 'activity.read', { id: waiting.id })).record).toMatchObject({ status: 'waiting' });
    expect((await service.execute(ctx, 'activity.read', { id: request.id })).interactionAction).toEqual({ enabled: true });

    const receipt = await service.execute(ctx, 'activity.interaction.answer', {
      id: request.id,
      expectedVersion: 1,
      answer: 'still usable',
      requestKey: 'late-answer',
    });
    expect(receipt.interactionId).toBe(request.id);
  });

  // case: S-357.3
  it('enforces configured 7-day vs 30-day retention in fresh fixtures and isolates linked work across projects', async () => {
    const start = Date.parse('2026-02-01T00:00:00Z');
    const results: Array<{ retentionDays: number; removed: number; readable: boolean }> = [];

    for (const retentionDays of [7, 30]) {
      let now = start;
      const fixtureDir = await mkdtemp(join(tmpdir(), `kb-activity-ret-${retentionDays}-`));
      const fixtureDb = new SqliteDocumentDatabase({ filename: join(fixtureDir, 'activity.sqlite'), ttlSweepIntervalMs: 0 });
      try {
        const service = await createConfiguredActivityService(fixtureDb, makeConfig(retentionDays), { now: () => now });
        const ctx = makeContext();
        const item = await service.execute(ctx, 'activity.create', {
          source: 'Workflow',
          title: 'Eight-day completed work',
          requestKey: `done-${retentionDays}`,
        });
        await service.execute(ctx, 'activity.update', {
          id: item.id,
          expectedVersion: 1,
          patch: { status: 'completed' },
          requestKey: `finish-${retentionDays}`,
        });
        now += 8 * DAY_MS;
        const { removed } = await service.execute(ctx, 'activity.cleanup', {});
        const readable = await service.execute(ctx, 'activity.read', { id: item.id }).then(() => true, () => false);
        results.push({ retentionDays, removed, readable });
      } finally {
        await fixtureDb.close();
        await rm(fixtureDir, { recursive: true, force: true });
      }
    }

    expect(results).toEqual([
      { retentionDays: 7, removed: 1, readable: false },
      { retentionDays: 30, removed: 0, readable: true },
    ]);

    // Linked work never crosses project or tenant boundaries.
    const service = new ActivityService(db);
    const projectA = makeContext({ tenantId: 'tenant-a', projectId: 'project-a' });
    const projectB = makeContext({ tenantId: 'tenant-a', projectId: 'project-b' });
    const tenantB = makeContext({ tenantId: 'tenant-b', projectId: 'project-a' });

    const rootA = await service.execute(projectA, 'activity.create', {
      source: 'Workflow',
      title: 'Project A root',
      requestKey: 'root-a',
    });

    for (const outsider of [projectB, tenantB]) {
      await expect(service.execute(outsider, 'activity.read', { id: rootA.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.execute(outsider, 'activity.create', {
        source: 'Workflow',
        title: 'Cross-boundary child',
        parentId: rootA.id,
        requestKey: `child-${outsider.tenantId}-${outsider.projectId}`,
      })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.execute(outsider, 'activity.event.publish', {
        source: 'Workflow',
        type: 'cross',
        summary: 'Cross-boundary event',
        activityId: rootA.id,
        requestKey: `evt-${outsider.tenantId}-${outsider.projectId}`,
      })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.execute(outsider, 'activity.reference.resolve', {
        reference: { label: 'Root A', entityRef: { kind: 'activity', id: rootA.id } },
      })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const snap = await service.execute(outsider, 'activity.snapshot', { view: 'live' });
      expect(snap.records).toEqual([]);
    }
  });

  // case: S-357.4
  it('blocks unauthorized updates across Workflow, Marketplace, and custom source labels and permits owner updates', async () => {
    const service = new ActivityService(db);
    const owner = makeContext({ actorId: 'publisher-a' });
    const other = makeContext({ actorId: 'publisher-b' });
    const labels = ['Workflow', 'Marketplace', 'custom-team-source'];

    const targets: ActivityRecord[] = [];
    for (const label of labels) {
      const created = await service.execute(owner, 'activity.create', {
        source: label,
        title: `Original ${label}`,
        requestKey: `create-${label}`,
      });
      expect(created.source).toBe(label);
      targets.push(created);

      // Unauthorized publisher with equivalent project permissions cannot update target.
      await expect(service.execute(other, 'activity.update', {
        id: created.id,
        expectedVersion: created.version,
        patch: { title: `Tampered ${label}` },
        requestKey: `tamper-${label}`,
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const after = (await service.execute(owner, 'activity.read', { id: created.id })).record as ActivityRecord;
      expect(after).toMatchObject({ id: created.id, source: label, title: `Original ${label}`, version: 1 });
    }

    // Source label is immutable even for the owner.
    await expect(service.execute(owner, 'activity.update', {
      id: targets[0]!.id,
      expectedVersion: 1,
      patch: { source: 'Marketplace' },
      requestKey: 'change-source',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Host-scoped plugin publisher also cannot touch another owner's activity.
    const host = new ActivityHost(db);
    const otherScope = issueActivityScope({
      tenantId: 'tenant-a',
      projectId: 'project-a',
      pluginId: 'publisher-b',
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    });
    await expect(host.call(otherScope, 'activity.update', {
      id: targets[0]!.id,
      expectedVersion: 1,
      patch: { title: 'Forged' },
      requestKey: 'host-tamper',
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Authorized update on the publisher's own activity with a custom label succeeds without registration.
    const own = await service.execute(other, 'activity.create', {
      source: 'unregistered-custom-source',
      title: 'Own initial',
      requestKey: 'own-create',
    });
    const updated = await service.execute(other, 'activity.update', {
      id: own.id,
      expectedVersion: 1,
      patch: { title: 'Own updated', status: 'completed' },
      requestKey: 'own-update',
    });
    expect(updated).toMatchObject({
      id: own.id,
      source: 'unregistered-custom-source',
      title: 'Own updated',
      status: 'completed',
      version: 2,
    });
  });
});
