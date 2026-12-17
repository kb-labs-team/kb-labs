import { describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase } from './inmemory/adapters/document-database.js';
import { ActivityService, type ActivityContext } from './activity.js';

const context: ActivityContext = {
  tenantId: 'tenant', projectId: 'project', actorId: 'publisher', actorType: 'machine',
  permissions: ['activity.read', 'activity.publish', 'activity.update', 'activity.control', 'activity.answer', 'activity.subscribe', 'activity.admin'],
};
const create = (service: ActivityService, key = 'root') => service.execute(context, 'activity.create', {
  source: 'test', title: 'Root', requestKey: key, actions: ['pause', 'resume', 'cancel', 'retry'],
});

describe('Activity service', () => {
  // case: S-353.2
  it('creates scoped idempotent children and retains independent parent state', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const root = await create(service);
    const input = { source: 'test', title: 'Child', parentId: root.id, requestKey: 'child' };
    const child = await service.execute(context, 'activity.create', input);
    expect((await service.execute(context, 'activity.create', input)).id).toBe(child.id);
    await expect(service.execute(context, 'activity.create', { ...input, title: 'Changed' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await service.execute(context, 'activity.update', { id: child.id, expectedVersion: 1, patch: { status: 'completed' }, requestKey: 'done' });
    await expect(service.execute(context, 'activity.update', { id: child.id, expectedVersion: 1, patch: { status: 'running' }, requestKey: 'old' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await service.execute(context, 'activity.read', { id: root.id })).record).toMatchObject({ status: 'running' });
    expect((await service.execute(context, 'activity.children', { parentId: root.id })).count).toBe(1);
    await expect(service.execute({ ...context, projectId: 'other' }, 'activity.read', { id: root.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  // case: S-355.2
  it('accepts a single answer without exposing it in changes', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const root = await create(service);
    const request = await service.execute(context, 'activity.interaction.open', {
      activityId: root.id, kind: 'text', prompt: 'Enter text', inputSchema: { type: 'string', minLength: 1 }, requestKey: 'open',
    });
    const answer = { id: request.id, expectedVersion: 1, answer: 'private value', requestKey: 'answer' };
    const receipt = await service.execute(context, 'activity.interaction.answer', answer);
    expect(await service.execute(context, 'activity.interaction.answer', answer)).toEqual(receipt);
    await expect(service.execute(context, 'activity.interaction.answer', { ...answer, requestKey: 'second' })).rejects.toMatchObject({ code: 'CONFLICT' });
    const snapshot = await service.execute(context, 'activity.snapshot', { view: 'live' });
    expect(JSON.stringify(await service.execute(context, 'activity.changes', { cursor: snapshot.cursor }))).not.toContain('private value');
    expect((await service.execute(context, 'activity.interaction.pull', { id: request.id })).records[0]!.answer).toBe('private value');
  });

  // case: S-355.5
  it('rejects human-only answers from machine identities', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const root = await create(service);
    const request = await service.execute(context, 'activity.interaction.open', {
      activityId: root.id, kind: 'acknowledgement', prompt: 'Approve', inputSchema: { type: 'boolean' }, humanOnly: true, requestKey: 'open',
    });
    await expect(service.execute(context, 'activity.interaction.answer', {
      id: request.id, expectedVersion: 1, answer: true, requestKey: 'answer',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  // case: S-357.2
  it('retains active work and removes expired terminal work and standalone events', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const service = new ActivityService(new InMemoryDocumentDatabase(), { now: () => now });
    const done = await create(service, 'done');
    const waiting = await create(service, 'waiting');
    await service.execute(context, 'activity.update', { id: done.id, expectedVersion: 1, patch: { status: 'completed' }, requestKey: 'finish' });
    await service.execute(context, 'activity.update', { id: waiting.id, expectedVersion: 1, patch: { status: 'waiting' }, requestKey: 'wait' });
    await service.execute(context, 'activity.interaction.open', { activityId: waiting.id, kind: 'text', prompt: 'Input', inputSchema: { type: 'string' }, requestKey: 'open' });
    await service.execute(context, 'activity.event.publish', { source: 'test', type: 'changed', summary: 'Event', requestKey: 'event' });
    const snapshot = await service.execute(context, 'activity.snapshot', { view: 'live' });
    now += 13 * 86400000;
    expect(await service.execute(context, 'activity.cleanup', {})).toEqual({ removed: 0 });
    now += 2 * 86400000;
    expect(await service.execute(context, 'activity.cleanup', {})).toEqual({ removed: 2 });
    await expect(service.execute(context, 'activity.read', { id: done.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await service.execute(context, 'activity.read', { id: waiting.id })).record).toMatchObject({ status: 'waiting' });
    await expect(service.execute(context, 'activity.changes', { cursor: snapshot.cursor })).rejects.toMatchObject({ code: 'RESYNC_REQUIRED' });
  });

  // case: S-357.3
  it.each([[7, 1], [30, 0]])('applies %i day retention', async (retentionDays, removed) => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const service = new ActivityService(new InMemoryDocumentDatabase(), { now: () => now, retentionDays });
    const done = await create(service);
    await service.execute(context, 'activity.update', { id: done.id, expectedVersion: 1, patch: { status: 'completed' }, requestKey: 'done' });
    now += 8 * 86400000;
    expect(await service.execute(context, 'activity.cleanup', {})).toEqual({ removed });
  });

  // case: S-358.1
  it('keeps controls pending until the owner acknowledges and rejects duplicate commands', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const root = await create(service);
    const command = await service.execute(context, 'activity.control', { id: root.id, action: 'pause', expectedVersion: 1, requestKey: 'pause' });
    expect((await service.execute(context, 'activity.read', { id: root.id })).record).toMatchObject({ status: 'running' });
    await expect(service.execute(context, 'activity.control', { id: root.id, action: 'pause', expectedVersion: 1, requestKey: 'another' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await service.execute(context, 'activity.control.pull', { id: command.id })).records[0]).toMatchObject({ id: command.id, status: 'pending' });
    expect((await service.execute(context, 'activity.control.pull', { id: command.id })).records[0]).toMatchObject({ status: 'uncertain' });
    await service.execute(context, 'activity.control.acknowledge', { id: command.id, outcome: 'acknowledged', requestKey: 'ack' });
    expect((await service.execute(context, 'activity.read', { id: root.id })).record).toMatchObject({ status: 'paused' });
  });

  it('keeps interaction answers out of the control inbox and controls out of the answer inbox', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const root = await create(service);
    const interaction = await service.execute(context, 'activity.interaction.open', {
      activityId: root.id, kind: 'acknowledgement', prompt: 'Approve', inputSchema: { type: 'boolean' }, requestKey: 'open-inbox',
    });
    const answer = await service.execute(context, 'activity.interaction.answer', {
      id: interaction.id, expectedVersion: 1, answer: true, requestKey: 'answer-inbox',
    });
    const control = await service.execute(context, 'activity.control', {
      id: root.id, action: 'pause', expectedVersion: 1, requestKey: 'control-inbox',
    });
    expect((await service.execute(context, 'activity.control.pull', {})).records.map(r => r.id)).toEqual([control.id]);
    expect((await service.execute(context, 'activity.interaction.pull', {})).records.map(r => r.id)).toEqual([answer.id]);
  });

  // case: S-358.4
  it('notifies once for requests and never for progress, and unsubscribe stops delivery', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const root = await create(service);
    const sub = { id: root.id, requestKey: 'sub' };
    await service.execute(context, 'activity.subscribe', sub);
    await service.execute(context, 'activity.subscribe', { ...sub, requestKey: 'sub-again' });
    expect((await service.execute(context, 'activity.subscriptions', {})).records).toHaveLength(1);
    await service.execute(context, 'activity.update', { id: root.id, expectedVersion: 1, patch: { progress: { completed: 1 } }, requestKey: 'tick' });
    expect((await service.execute(context, 'activity.notifications', {})).records).toHaveLength(0);
    await service.execute(context, 'activity.interaction.open', { activityId: root.id, kind: 'text', prompt: 'Input', inputSchema: { type: 'string' }, requestKey: 'open' });
    const notifications = await service.execute(context, 'activity.notifications', {});
    expect(notifications.records).toHaveLength(1);
    await service.execute(context, 'activity.notification.read', { id: notifications.records[0]!.id, requestKey: 'read' });
    expect((await service.execute(context, 'activity.snapshot', { view: 'inbox' })).records).toHaveLength(1);
    await service.execute(context, 'activity.unsubscribe', { id: root.id, requestKey: 'unsub' });
    await service.execute(context, 'activity.update', { id: root.id, expectedVersion: 2, patch: { status: 'completed' }, requestKey: 'done' });
    expect((await service.execute(context, 'activity.notifications', {})).records).toHaveLength(1);
  });

  // case: S-355.6
  it('marks delivered answers uncertain on repeat until the owner reconciles', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const root = await create(service);
    const request = await service.execute(context, 'activity.interaction.open', { activityId: root.id, kind: 'text', prompt: 'Input', inputSchema: { type: 'string' }, requestKey: 'open' });
    await service.execute(context, 'activity.interaction.answer', { id: request.id, expectedVersion: 1, answer: 'secret', requestKey: 'answer' });
    expect((await service.execute(context, 'activity.interaction.pull', { id: request.id })).records[0]).toMatchObject({ status: 'pending' });
    expect((await service.execute(context, 'activity.interaction.pull', { id: request.id })).records[0]).toMatchObject({ status: 'uncertain' });
    await service.execute(context, 'activity.interaction.acknowledge', { id: request.id, outcome: 'acknowledged', requestKey: 'reconcile' });
    expect((await service.execute(context, 'activity.interaction.pull', { id: request.id })).records).toHaveLength(0);
  });

  // case: S-356.6
  it('keeps paged snapshots ordered at their original boundary', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const root = await create(service);
    const first = await service.execute(context, 'activity.create', { source: 'test', title: 'First', parentId: root.id, requestKey: 'first' });
    const second = await service.execute(context, 'activity.create', { source: 'test', title: 'Second', parentId: root.id, requestKey: 'second' });
    const page = await service.execute(context, 'activity.children', { parentId: root.id, pageSize: 1 });
    expect(page.records[0]?.id).toBe(first.id);
    await service.execute(context, 'activity.update', { id: second.id, expectedVersion: 1, patch: { status: 'completed' }, requestKey: 'done' });
    const next = await service.execute(context, 'activity.children', { parentId: root.id, pageSize: 1, pageToken: page.nextPageToken });
    expect(next.records[0]).toMatchObject({ id: second.id, status: 'running' });
    const live = await service.execute(context, 'activity.snapshot', { view: 'live', pageSize: 1 });
    expect(live.records[0]?.id).toBe(first.id);
  });

  // case: S-355.6
  it('removes delivered answer contents after acknowledgement and retains unresolved work', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const docs = new InMemoryDocumentDatabase();
    const service = new ActivityService(docs, { now: () => now, retentionDays: 1 });
    const root = await create(service);
    const request = await service.execute(context, 'activity.interaction.open', { activityId: root.id, kind: 'text', prompt: 'Input', inputSchema: { type: 'string' }, requestKey: 'open' });
    await service.execute(context, 'activity.interaction.answer', { id: request.id, expectedVersion: 1, answer: 'sensitive-payload', requestKey: 'answer' });
    await service.execute(context, 'activity.update', { id: root.id, expectedVersion: 1, patch: { status: 'completed' }, requestKey: 'done' });
    now += 2 * 86400000;
    expect(await service.execute(context, 'activity.cleanup', {})).toEqual({ removed: 0 });
    await service.execute(context, 'activity.interaction.acknowledge', { id: request.id, outcome: 'acknowledged', requestKey: 'ack' });
    expect(JSON.stringify(await docs.find('platform_activity_v1', {}))).not.toContain('sensitive-payload');
    expect(await service.execute(context, 'activity.cleanup', {})).toEqual({ removed: 2 });
    await expect(create(service)).rejects.toMatchObject({ code: 'EXPIRED' });
  });

});

// case: S-369.11
it('separates local operator decisions from human-only approvals and ordinary machine requests', async () => {
  const service = new ActivityService(new InMemoryDocumentDatabase());
  const root = await create(service);
  const operator: ActivityContext = { ...context, localOperator: true };
  for (const humanOnly of [false, true]) {
    const request = await service.execute(context, 'activity.interaction.open', {
      activityId: root.id, kind: 'acknowledgement', prompt: 'Approve', inputSchema: { type: 'boolean' },
      humanOnly, operatorOnly: true, requestKey: 'open-' + humanOnly,
    });
    const answer = { id: request.id, expectedVersion: 1, answer: true, requestKey: 'decision-' + humanOnly };
    await expect(service.execute(context, 'activity.interaction.answer', answer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await service.execute(operator, 'activity.read', { id: request.id })).interactionAction?.enabled).toBe(!humanOnly);
    const result = service.execute(operator, 'activity.interaction.answer', answer);
    if (humanOnly) { await expect(result).rejects.toMatchObject({ code: 'FORBIDDEN' }); }
    else { await expect(result).resolves.toMatchObject({ interactionId: request.id }); }
  }
});
