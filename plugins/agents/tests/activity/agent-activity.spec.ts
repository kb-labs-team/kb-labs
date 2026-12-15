import { describe, expect, it, vi } from 'vitest';
import { createAgentActivityPublisher } from '../../src/activity/agent-activity.js';
import type { AgentEvent } from '../../src/contracts/events.js';

function event(type: string, data: Record<string, unknown>, agentId?: string): AgentEvent {
  return { type, data, agentId, timestamp: '2026-12-15T00:00:00Z' } as AgentEvent;
}

function activityFixture() {
  let next = 0;
  const activity = {
    create: vi.fn(async (input: { title: string; parentId?: string }) => ({
      id: 'activity-' + ++next, version: 1, title: input.title, parentId: input.parentId,
    })),
    update: vi.fn(async (input: { id: string; expectedVersion: number }) => ({
      id: input.id, version: input.expectedVersion + 1,
    })),
  };
  return activity;
}

describe('agent activity publication', () => {
  // case: S-360.1
  it('publishes progress and a terminal outcome without conversation content', async () => {
    const activity = activityFixture();
    const publisher = createAgentActivityPublisher(activity, 'run-1');
    await publisher.start();
    publisher.event(event('progress:update', { progress: 35, message: 'private phrase' }));
    await publisher.finish(true);
    expect(activity.create).toHaveBeenCalledTimes(1);
    expect(activity.create.mock.calls[0]?.[0].title).toMatch(/^Agent run · [a-f0-9]{10}$/);
    expect(activity.update).toHaveBeenCalledWith(expect.objectContaining({
      id: 'activity-1', patch: { progress: { completed: 35, total: 100, unit: 'percent' } },
    }));
    expect(activity.update).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'activity-1', patch: { status: 'completed' },
    }));
    expect(JSON.stringify([...activity.create.mock.calls, ...activity.update.mock.calls])).not.toContain('private phrase');
  });

  // case: S-360.1
  it('reports observed iterations without treating the safety limit as a completion estimate', async () => {
    const activity = activityFixture();
    const publisher = createAgentActivityPublisher(activity, 'run-iterations');
    await publisher.start();
    publisher.event(event('iteration:end', { iteration: 2, hadToolCalls: true, toolCallCount: 1 }));
    await publisher.finish(true);
    expect(activity.update).toHaveBeenCalledWith(expect.objectContaining({
      patch: { progress: { message: 'Iterations completed: 2' } },
    }));
  });

  // case: S-360.2
  it('keeps overlapping subtask outcomes attached to the run', async () => {
    const activity = activityFixture();
    const publisher = createAgentActivityPublisher(activity, 'run-2');
    await publisher.start();
    publisher.event(event('subtask:start', { subtaskId: 'one', description: 'private phrase' }));
    publisher.event(event('subtask:start', { subtaskId: 'two', description: 'private phrase' }));
    publisher.event(event('subtask:end', { subtaskId: 'two', success: false }));
    publisher.event(event('subtask:end', { subtaskId: 'one', success: true }));
    await publisher.finish(true);
    expect(activity.create.mock.calls.slice(1).map(([input]) => input.title)).toEqual(['Agent subtask 1', 'Agent subtask 2']);
    expect(activity.create.mock.calls.slice(1).map(([input]) => input.parentId)).toEqual(['activity-1', 'activity-1']);
    expect(activity.update.mock.calls).toEqual(expect.arrayContaining([
      [expect.objectContaining({ id: 'activity-3', patch: { status: 'failed' } })],
      [expect.objectContaining({ id: 'activity-2', patch: { status: 'completed' } })],
    ]));
    expect(JSON.stringify([...activity.create.mock.calls, ...activity.update.mock.calls])).not.toContain('private phrase');
  });

  // case: S-360.3
  it('does not throw or repeat publication after a failure', async () => {
    const activity = activityFixture();
    activity.create.mockRejectedValueOnce(new Error('unavailable'));
    const publisher = createAgentActivityPublisher(activity, 'run-3');
    await publisher.start();
    publisher.event(event('progress:update', { progress: 10 }));
    await expect(publisher.finish(false)).resolves.toBeUndefined();
    expect(activity.create).toHaveBeenCalledTimes(1);
  });
});

describe('agent session references', () => {
  // case: S-361.7
  it('publishes the actual session reference without exposing task content', async () => {
    const activity = activityFixture();
    const publisher = createAgentActivityPublisher(activity, 'run-session');
    await publisher.start('session-123');
    await publisher.finish(false);
    expect(activity.create).toHaveBeenCalledWith(expect.objectContaining({
      references: [{ label: 'Open agent session', entityRef: { kind: 'agent-session', id: 'session-123' } }],
    }));
  });
});

describe('delegated activity isolation', () => {
  // case: S-366.1
  // case: S-366.2
  // case: S-366.4
  it('links nested children and records cancellation without copying private text', async () => {
    const activity = activityFixture();
    const publisher = createAgentActivityPublisher(activity, 'nested-run');
    await publisher.start();
    publisher.event(event('subtask:start', { subtaskId: 'parent', description: 'private' }, 'root'));
    publisher.event(event('subtask:start', { subtaskId: 'child', description: 'private' }, 'parent'));
    publisher.event(event('subtask:end', { subtaskId: 'child', success: false, cancelled: true }, 'parent'));
    publisher.event(event('subtask:end', { subtaskId: 'parent', success: false }, 'root'));
    await publisher.finish(false);
    expect(activity.create.mock.calls[2]?.[0].parentId).toBe('activity-2');
    expect(activity.update).toHaveBeenCalledWith(expect.objectContaining({
      id: 'activity-3', patch: { status: 'cancelled' },
    }));
    expect(JSON.stringify([...activity.create.mock.calls, ...activity.update.mock.calls])).not.toContain('private');
  });

  // case: S-366.5
  it('isolates failed updates from the caller and does not retry publication', async () => {
    const activity = activityFixture();
    activity.update.mockRejectedValueOnce(new Error('unavailable'));
    const publisher = createAgentActivityPublisher(activity, 'failed-update');
    await publisher.start();
    publisher.event(event('progress:update', { progress: 10 }));
    await expect(publisher.finish(true)).resolves.toBeUndefined();
    expect(activity.update).toHaveBeenCalledTimes(1);
  });
});
