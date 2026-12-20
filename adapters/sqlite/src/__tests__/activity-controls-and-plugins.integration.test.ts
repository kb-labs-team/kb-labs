import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ActivityService,
  type ActivityContext,
  type ActivityEvent,
  type ActivityInteraction,
  type ActivityRecord,
} from '../../../../core/platform/src/activity.js';
import {
  ActivityHost,
  bindPluginActivity,
  issueActivityScope,
  type ActivityScopeIdentity,
} from '../../../../core/platform/src/activity-host.js';
import type { BaseDocument } from '../../../../core/platform/src/adapters/database.js';
import { SqliteDocumentDatabase } from '../document-database.js';

const ALL_PERMISSIONS = [
  'activity.read',
  'activity.publish',
  'activity.update',
  'activity.control',
  'activity.answer',
  'activity.subscribe',
  'activity.admin',
] as const;

type ActivityRow = BaseDocument & {
  category: string;
  value: unknown;
};

function makeContext(overrides: Partial<ActivityContext> & Pick<ActivityContext, 'actorId'>): ActivityContext {
  return {
    tenantId: 'tenant-1',
    projectId: 'project-a',
    actorType: 'machine',
    permissions: ALL_PERMISSIONS,
    ...overrides,
  };
}

function makeScope(identity: ActivityScopeIdentity): string {
  return issueActivityScope(identity);
}

async function withDiskDb(run: (ctx: {
  filename: string;
  db: () => SqliteDocumentDatabase;
  reopen: () => Promise<SqliteDocumentDatabase>;
}) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-activity-w4-'));
  const filename = join(dir, 'activity.sqlite');
  let current = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
  const reopen = async (): Promise<SqliteDocumentDatabase> => {
    await current.close();
    current = new SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
    return current;
  };
  try {
    await run({ filename, db: () => current, reopen });
  } finally {
    await current.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe('Activity controls and subscriptions over SQLite', () => {
  // case: S-358.2
  it('retries a failed operation idempotently with a single linked attempt and preserves failure history', async () => {
    await withDiskDb(async ({ db, reopen }) => {
      const owner = makeContext({ actorId: 'owner-svc', actorType: 'machine' });
      const operator = makeContext({ actorId: 'human-op', actorType: 'human' });

      let service = new ActivityService(db());
      const failed = await service.execute(owner, 'activity.create', {
        source: 'deploy-plugin',
        title: 'Deploy release',
        actions: ['retry', 'cancel'],
        requestKey: 'create-deploy',
      });
      await service.execute(owner, 'activity.update', {
        id: failed.id,
        expectedVersion: 1,
        patch: { status: 'failed', outcome: 'exit-code-1', summary: 'Migration failed' },
        requestKey: 'mark-failed',
      });

      const retryInput = {
        id: failed.id,
        action: 'retry' as const,
        expectedVersion: 2,
        requestKey: 'retry-once',
      };
      const firstReceipt = await service.execute(operator, 'activity.control', retryInput);
      const secondReceipt = await service.execute(operator, 'activity.control', retryInput);
      expect(secondReceipt).toEqual(firstReceipt);

      const pulled = await service.execute(owner, 'activity.control.pull', { id: firstReceipt.id });
      expect(pulled.records).toHaveLength(1);
      expect(pulled.records[0]?.action).toBe('retry');

      const acked = await service.execute(owner, 'activity.control.acknowledge', {
        id: firstReceipt.id,
        outcome: 'acknowledged',
        requestKey: 'ack-retry',
      });
      expect(acked.status).toBe('acknowledged');
      expect(acked.attemptId).toBeTruthy();

      // Reopen SQLite to prove durability of both original failure and linked retry attempt.
      service = new ActivityService(await reopen());
      const original = await service.execute(operator, 'activity.read', { id: failed.id });
      expect(original.record).toMatchObject({
        id: failed.id,
        status: 'failed',
        outcome: 'exit-code-1',
        summary: 'Migration failed',
      });
      const children = await service.execute(operator, 'activity.children', { parentId: failed.id });
      expect(children.count).toBe(1);
      expect(children.records).toHaveLength(1);
      expect(children.records[0]).toMatchObject({
        id: acked.attemptId,
        parentId: failed.id,
        status: 'running',
      });
      const history = await service.execute(operator, 'activity.snapshot', { view: 'history' });
      expect(history.records.some((record) => record.id === failed.id)).toBe(true);
    });
  });

  // case: S-358.5
  it('stops subscription notifications after unsubscribe while keeping completion in history', async () => {
    await withDiskDb(async ({ db, reopen }) => {
      const owner = makeContext({ actorId: 'owner-svc', actorType: 'machine' });
      const subscriber = makeContext({ actorId: 'user-1', actorType: 'human' });

      let service = new ActivityService(db());
      const work = await service.execute(owner, 'activity.create', {
        source: 'build-plugin',
        title: 'Build artifacts',
        requestKey: 'create-build',
      });
      await service.execute(subscriber, 'activity.subscribe', {
        id: work.id,
        requestKey: 'sub-build',
      });
      expect((await service.execute(subscriber, 'activity.subscriptions', {})).records).toEqual([
        { id: work.id, subscribed: true },
      ]);

      await service.execute(subscriber, 'activity.unsubscribe', {
        id: work.id,
        requestKey: 'unsub-build',
      });

      // Another process/client reading after reopen sees the subscription gone.
      service = new ActivityService(await reopen());
      expect((await service.execute(subscriber, 'activity.subscriptions', {})).records).toEqual([]);

      await service.execute(owner, 'activity.update', {
        id: work.id,
        expectedVersion: 1,
        patch: { status: 'completed', outcome: 'ok' },
        requestKey: 'complete-build',
      });

      const history = await service.execute(subscriber, 'activity.snapshot', { view: 'history' });
      expect(history.records.some((record) => record.id === work.id && record.recordType === 'activity' && record.status === 'completed')).toBe(true);
      expect((await service.execute(subscriber, 'activity.notifications', {})).records).toEqual([]);
    });
  });

  // case: S-358.6
  it('drops revoked subscription delivery and blocks human-only approvals without verified human identity', async () => {
    await withDiskDb(async ({ db }) => {
      const owner = makeContext({ actorId: 'owner-svc', actorType: 'machine' });
      const member = makeContext({ actorId: 'member-1', actorType: 'human', authorizationVersion: 'v1' });
      const machine = makeContext({ actorId: 'ci-bot', actorType: 'machine' });
      const localOp = makeContext({ actorId: 'local-studio', actorType: 'machine', localOperator: true });
      const shared = makeContext({ actorId: 'shared-kiosk', actorType: 'shared' });

      const allowedActors = new Set<string>(['owner-svc', 'member-1', 'ci-bot', 'local-studio', 'shared-kiosk']);
      const service = new ActivityService(db(), {
        authorize: (ctx, _action, resource) => {
          if (!resource) { return true; }
          return allowedActors.has(ctx.actorId);
        },
      });

      const work = await service.execute(owner, 'activity.create', {
        source: 'release-plugin',
        title: 'Production release',
        requestKey: 'create-release',
      });
      await service.execute(member, 'activity.subscribe', {
        id: work.id,
        requestKey: 'sub-release',
      });
      const beforeRevoke = await service.execute(member, 'activity.snapshot', { view: 'live' });

      const approval = await service.execute(owner, 'activity.interaction.open', {
        activityId: work.id,
        kind: 'acknowledgement',
        prompt: 'Approve production deploy',
        inputSchema: { type: 'boolean' },
        humanOnly: true,
        requestKey: 'open-approval',
      });
      expect((await service.execute(member, 'activity.notifications', {})).records).toHaveLength(1);

      // Revoke member's access before the next change.
      allowedActors.delete('member-1');
      const revokedMember: ActivityContext = { ...member, authorizationVersion: 'v2' };

      await service.execute(owner, 'activity.update', {
        id: work.id,
        expectedVersion: 1,
        patch: { status: 'waiting', summary: 'Waiting on approval' },
        requestKey: 'wait-release',
      });

      expect((await service.execute(revokedMember, 'activity.subscriptions', {})).records).toEqual([]);
      expect((await service.execute(revokedMember, 'activity.notifications', {})).records).toEqual([]);
      await expect(service.execute(revokedMember, 'activity.read', { id: work.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.execute(revokedMember, 'activity.changes', { cursor: beforeRevoke.cursor })).rejects.toMatchObject({ code: 'RESYNC_REQUIRED' });

      // Machine credential, local operator, and unverified shared identity cannot answer humanOnly.
      await expect(service.execute(machine, 'activity.interaction.answer', {
        id: approval.id,
        expectedVersion: 1,
        answer: true,
        requestKey: 'ans-machine',
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(service.execute(localOp, 'activity.interaction.answer', {
        id: approval.id,
        expectedVersion: 1,
        answer: true,
        requestKey: 'ans-local-op',
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(service.execute(shared, 'activity.interaction.answer', {
        id: approval.id,
        expectedVersion: 1,
        answer: true,
        requestKey: 'ans-shared',
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Approval remains open until a verified human identity answers it.
      const stillOpen = await service.execute(owner, 'activity.read', { id: approval.id });
      expect((stillOpen.record as ActivityInteraction).status).toBe('open');

      const verifiedHuman = makeContext({ actorId: 'owner-svc', actorType: 'human' });
      const receipt = await service.execute(verifiedHuman, 'activity.interaction.answer', {
        id: approval.id,
        expectedVersion: 1,
        answer: true,
        requestKey: 'ans-human',
      });
      expect(receipt.status).toBe('pending');
    });
  });
});

describe('Native plugin Activity through ActivityHost over SQLite', () => {
  // case: S-359.1
  it('creates, updates, and reads plugin work across independent processes with bound source', async () => {
    await withDiskDb(async ({ db, reopen }) => {
      const host = new ActivityHost(db());
      const scopeA = makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-fixture',
        permissions: ['activity.publish', 'activity.update', 'activity.read'],
      });
      const plugin = bindPluginActivity(host, scopeA);

      // Binding alone creates no records.
      expect((await plugin.snapshot({ view: 'live' })).records).toEqual([]);

      const created = await host.call(scopeA, 'activity.create', {
        source: 'spoofed-source',
        title: 'Fixture job',
        requestKey: 'fixture-create',
      }) as ActivityRecord;
      expect(created.source).toBe('plugin-fixture');
      expect(created.owner).toBe('plugin-fixture');

      const updated = await plugin.update({
        id: created.id,
        expectedVersion: 1,
        patch: { progress: { completed: 2, total: 5, message: 'Working' } },
        requestKey: 'fixture-progress',
      });
      expect(updated.progress).toEqual({ completed: 2, total: 5, message: 'Working' });

      // Reopen SQLite and read via an independent ActivityService (separate CLI process).
      const cliService = new ActivityService(await reopen());
      const cliRead = await cliService.execute(
        makeContext({ actorId: 'cli-reader', actorType: 'human', permissions: ['activity.read'] }),
        'activity.read',
        { id: created.id },
      );
      const pluginRead = await bindPluginActivity(new ActivityHost(db()), scopeA).read(created.id);
      expect(cliRead.record).toMatchObject({
        id: created.id,
        source: 'plugin-fixture',
        status: 'running',
        progress: { completed: 2, total: 5, message: 'Working' },
      });
      expect(pluginRead.record).toEqual(cliRead.record);
    });
  });

  // case: S-359.2
  it('persists parent and child records with final results once across SQLite reopen', async () => {
    await withDiskDb(async ({ db, reopen }) => {
      const host = new ActivityHost(db());
      const scopeA = makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-fixture',
        permissions: ['activity.publish', 'activity.update', 'activity.read'],
      });
      const plugin = bindPluginActivity(host, scopeA);

      const root = await plugin.create({ title: 'Root task', requestKey: 'root-2' });
      const child = await plugin.create({ title: 'Child task', parentId: root.id, requestKey: 'child-2' });
      await plugin.update({ id: child.id, expectedVersion: 1, patch: { status: 'completed', outcome: 'child-ok' }, requestKey: 'child-done' });
      await plugin.update({ id: root.id, expectedVersion: 1, patch: { status: 'completed', outcome: 'root-ok' }, requestKey: 'root-done' });

      const reopened = bindPluginActivity(new ActivityHost(await reopen()), scopeA);
      const history = await reopened.snapshot({ view: 'history' });
      expect(history.records.filter((r) => r.id === root.id)).toHaveLength(1);
      expect(history.records.filter((r) => r.id === child.id)).toHaveLength(1);
      const children = await reopened.children(root.id);
      expect(children.count).toBe(1);
      expect(children.records[0]).toMatchObject({ id: child.id, parentId: root.id, status: 'completed', outcome: 'child-ok' });
    });
  });

  // case: S-359.3
  it('isolates projects A and B and blocks writes from plugins without publish permission', async () => {
    await withDiskDb(async ({ db }) => {
      const host = new ActivityHost(db());
      const pluginA = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-a',
        permissions: ['activity.publish', 'activity.update', 'activity.read'],
      }));
      const pluginB = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-b',
        pluginId: 'plugin-a',
        permissions: ['activity.publish', 'activity.update', 'activity.read'],
      }));
      const readOnlyScopeA = makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-ro',
        permissions: ['activity.read'],
      });

      const recordA = await pluginA.create({ title: 'Secret A', requestKey: 'secret-a' });

      await expect(pluginB.read(recordA.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(pluginB.create({ title: 'Cross child', parentId: recordA.id, requestKey: 'cross-child' }))
        .rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(host.call(readOnlyScopeA, 'activity.create', { title: 'Denied', source: 'plugin-a', requestKey: 'denied-write' }))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(host.call(readOnlyScopeA, 'activity.create', { title: 'Spoofed project', projectId: 'project-b', source: 'plugin-a', requestKey: 'spoof-proj' }))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  // case: S-359.4
  it('links workflow-step plugin publications to the host parent activity without creating work on reads', async () => {
    await withDiskDb(async ({ db }) => {
      const service = new ActivityService(db());
      const workflowStep = await service.execute(
        makeContext({ actorId: 'workflow-daemon', actorType: 'machine' }),
        'activity.create',
        { source: 'workflow', title: 'Step run', requestKey: 'wf-step' },
      );

      const host = new ActivityHost(db());
      const stepPlugin = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'step-plugin',
        parentId: workflowStep.id,
        permissions: ['activity.publish', 'activity.read'],
      }));
      const published = await stepPlugin.create({ title: 'Step work', requestKey: 'step-work' });
      expect(published.parentId).toBe(workflowStep.id);

      const readerPlugin = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'reader-plugin',
        permissions: ['activity.read'],
        readSources: ['step-plugin', 'workflow'],
      }));
      await readerPlugin.read(published.id);
      await readerPlugin.snapshot({ view: 'live' });

      const children = await service.execute(
        makeContext({ actorId: 'workflow-daemon', actorType: 'machine' }),
        'activity.children',
        { parentId: workflowStep.id },
      );
      expect(children.count).toBe(1);
      expect(children.records[0]?.id).toBe(published.id);
    });
  });

  // case: S-359.5
  it('delivers and acknowledges text replies asynchronously without exposing answer text in history', async () => {
    await withDiskDb(async ({ db, reopen }) => {
      const host = new ActivityHost(db());
      const scopeA = makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-interactive',
        permissions: ['activity.publish', 'activity.update', 'activity.read'],
      });
      const plugin = bindPluginActivity(host, scopeA);

      const work = await plugin.create({ title: 'Await user note', requestKey: 'note-work' });
      const req = await plugin.openInteraction({
        activityId: work.id,
        kind: 'text',
        prompt: 'Provide deployment note',
        inputSchema: { type: 'string', minLength: 1 },
        requestKey: 'note-req',
      });

      const cli = new ActivityService(db());
      const secretAnswer = 'SENSITIVE-OPERATOR-NOTE-9421';
      await cli.execute(
        makeContext({ actorId: 'cli-user', actorType: 'human', permissions: ['activity.answer', 'activity.read'] }),
        'activity.interaction.answer',
        { id: req.id, expectedVersion: 1, answer: secretAnswer, requestKey: 'note-answer' },
      );

      // Reopen SQLite to simulate plugin pulling the reply in a later worker turn.
      const resumed = bindPluginActivity(new ActivityHost(await reopen()), scopeA);
      const pulled = await resumed.pullAnswers({ id: req.id });
      expect(pulled.records).toHaveLength(1);
      expect(pulled.records[0]?.answer).toBe(secretAnswer);

      const acked = await resumed.acknowledgeInteraction(req.id, 'acknowledged', 'note-ack');
      expect(acked.status).toBe('acknowledged');

      const history = await resumed.snapshot({ view: 'history' });
      expect(JSON.stringify(history)).not.toContain(secretAnswer);

      const rawRows = await db().find<ActivityRow>('platform_activity_v1', {});
      expect(JSON.stringify(rawRows)).not.toContain(secretAnswer);
    });
  });

  // case: S-359.6
  it('enforces own-only read grants across read, snapshot, children, changes, and events, and denies no-grant plugins', async () => {
    await withDiskDb(async ({ db }) => {
      const host = new ActivityHost(db());
      const ownScope = makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-own',
        permissions: ['activity.read'],
      });
      const ownPublisher = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-own',
        permissions: ['activity.publish', 'activity.read'],
      }));
      const otherPublisher = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-other',
        permissions: ['activity.publish', 'activity.read'],
      }));
      const noGrant = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'plugin-none',
        permissions: [],
      }));

      const ownReader = bindPluginActivity(host, ownScope);
      const initialLive = await ownReader.snapshot({ view: 'live' });
      const initialHistory = await ownReader.snapshot({ view: 'history' });

      const ownRoot = await ownPublisher.create({ title: 'Own root', requestKey: 'own-root' });
      await ownPublisher.create({ title: 'Own child', parentId: ownRoot.id, requestKey: 'own-child' });
      const ownEvent = await ownPublisher.publishEvent({ type: 'info', summary: 'Own event', requestKey: 'own-evt' });

      const otherRoot = await otherPublisher.create({ title: 'Other root', requestKey: 'other-root' });
      const otherEvent = await otherPublisher.publishEvent({ type: 'info', summary: 'Other event', requestKey: 'other-evt' });

      await expect(ownReader.read(otherRoot.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(ownReader.read(otherEvent.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await ownReader.read(ownRoot.id)).record.id).toBe(ownRoot.id);

      const live = await ownReader.snapshot({ view: 'live' });
      expect(live.records.map((r) => r.id).sort()).not.toContain(otherRoot.id);
      expect(live.records.map((r) => r.id)).toContain(ownRoot.id);

      const children = await ownReader.children(ownRoot.id);
      expect(children.count).toBe(1);

      const history = await ownReader.snapshot({ view: 'history' });
      expect(history.records.map((r) => r.id)).toContain(ownEvent.id);
      expect(history.records.map((r) => r.id)).not.toContain(otherEvent.id);

      const liveChanges = await ownReader.changes(initialLive.cursor);
      const liveChangedIds = liveChanges.transitions.map((t) => t.recordId);
      expect(liveChangedIds).toContain(ownRoot.id);
      expect(liveChangedIds).not.toContain(otherRoot.id);

      const historyChanges = await ownReader.changes(initialHistory.cursor);
      const historyChangedIds = historyChanges.transitions.map((t) => t.recordId);
      expect(historyChangedIds).toContain(ownEvent.id);
      expect(historyChangedIds).not.toContain(otherEvent.id);

      await expect(ownReader.create({ title: 'Cannot write', requestKey: 'own-write-denied' }))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(noGrant.read(ownRoot.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(noGrant.snapshot({ view: 'live' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(noGrant.create({ title: 'No grant write', requestKey: 'none-write' }))
        .rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  // case: S-359.7
  it('supports single-source and wildcard read grants without granting write or cross-project access', async () => {
    await withDiskDb(async ({ db }) => {
      const host = new ActivityHost(db());
      const sourceA = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'source-a',
        permissions: ['activity.publish'],
      }));
      const sourceB = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'source-b',
        permissions: ['activity.publish'],
      }));
      const sourceC = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'source-c',
        permissions: ['activity.publish'],
      }));
      const projectBSource = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-b',
        pluginId: 'source-b',
        permissions: ['activity.publish'],
      }));

      const recA: ActivityRecord = await sourceA.create({ title: 'A work', requestKey: 'a-1' });
      const recB: ActivityRecord = await sourceB.create({ title: 'B work', requestKey: 'b-1' });
      const recC: ActivityRecord = await sourceC.create({ title: 'C work', requestKey: 'c-1' });
      const recOtherProject: ActivityRecord = await projectBSource.create({ title: 'Project B work', requestKey: 'pb-1' });

      const oneExtra = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'observer',
        permissions: ['activity.read'],
        readSources: ['source-b'],
      }));
      expect((await oneExtra.read(recB.id)).record.id).toBe(recB.id);
      await expect(oneExtra.read(recC.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(oneExtra.read(recA.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const wildcard = bindPluginActivity(host, makeScope({
        tenantId: 'tenant-1',
        projectId: 'project-a',
        pluginId: 'wildcard-observer',
        permissions: ['activity.read', 'activity.update'],
        readSources: ['*'],
      }));
      expect((await wildcard.read(recA.id)).record.id).toBe(recA.id);
      expect((await wildcard.read(recB.id)).record.id).toBe(recB.id);
      expect((await wildcard.read(recC.id)).record.id).toBe(recC.id);
      const evt: ActivityEvent = await sourceC.publishEvent({ type: 'note', summary: 'C note', requestKey: 'c-evt' });
      expect((await wildcard.read(evt.id)).record.id).toBe(evt.id);

      // Wildcard never grants write access to another publisher's work or crosses projects.
      await expect(wildcard.update({
        id: recA.id,
        expectedVersion: 1,
        patch: { title: 'Tampered' },
        requestKey: 'tamper-a',
      })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(wildcard.read(recOtherProject.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });
});
