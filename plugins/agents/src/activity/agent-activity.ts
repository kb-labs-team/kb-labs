import { createHash } from 'node:crypto';
import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import type { AgentEvent } from '../contracts/events.js';

type Activity = NonNullable<PluginCommandContextV3['platform']['activity']>;
type ActivityVersion = { id: string; version: number };
type ActivityWriter = {
  create(input: Parameters<Activity['create']>[0]): Promise<ActivityVersion>;
  update(input: Parameters<Activity['update']>[0]): Promise<ActivityVersion>;
};

/**
 * Publish only lifecycle and numeric progress. Agent events can contain prompts,
 * tool arguments and model output, so their text never crosses this boundary.
 * Publication failures disable this publisher and leave agent execution intact.
 */
export function createAgentActivityPublisher(activity: ActivityWriter | undefined, runId: string) {
  let root: ActivityVersion | undefined;
  const children = new Map<string, ActivityVersion>();
  let queue = Promise.resolve();
  let disabled = !activity;
  let started = false;
  let finished = false;
  let sequence = 0;
  let subtaskNumber = 0;
  let lastIteration = 0;
  const runLabel = createHash('sha256').update(runId).digest('hex').slice(0, 10);
  let lastProgress: number | undefined;
  const key = () => `agent-${runId}-${++sequence}`;

  function enqueue(work: () => Promise<void>): Promise<void> {
    queue = queue.then(async () => {
      if (!disabled) {
        try {
          await work();
        } catch {
          disabled = true;
        }
      }
    });
    return queue;
  }

  return {
    async getRootId(): Promise<string | undefined> { await queue; return root?.id; },
    start(sessionId?: string): Promise<void> {
      if (started || finished) { return queue; }
      started = true;
      return enqueue(async () => {
        if (activity) {
          root = await activity.create({ title: `Agent run · ${runLabel}`, requestKey: key(),
            ...(sessionId ? { references: [{ label: 'Open agent session', entityRef: { kind: 'agent-session', id: sessionId } }] } : {}),
          });
        }
      });
    },
    event(event: AgentEvent): void {
      if (!started || finished || !activity) { return; }
      if (!['progress:update', 'iteration:end', 'subtask:start', 'subtask:end'].includes(event.type)) { return; }
      void enqueue(async () => {
        if (!root || !activity) { return; }
        if ((event.type === 'progress:update' || event.type === 'iteration:end') && event.parentAgentId) { return; }
        if (event.type === 'progress:update') {
          const progress = event.data.progress;
          if (!Number.isFinite(progress) || progress < 0 || progress > 100 || progress === lastProgress) { return; }
          root = await activity.update({
            id: root.id, expectedVersion: root.version, requestKey: key(),
            patch: { progress: { completed: progress, total: 100, unit: 'percent' } },
          });
          lastProgress = progress;
        } else if (event.type === 'iteration:end') {
          const iteration = event.data.iteration;
          if (!Number.isSafeInteger(iteration) || iteration <= lastIteration) { return; }
          root = await activity.update({
            id: root.id, expectedVersion: root.version, requestKey: key(),
            patch: { progress: { message: `Iterations completed: ${iteration}` } },
          });
          lastIteration = iteration;
        } else if (event.type === 'subtask:start') {
          const id = event.data.subtaskId;
          if (children.has(id)) { return; }
          const parent = event.agentId ? children.get(event.agentId) : undefined;
          const child = await activity.create({ title: `Agent subtask ${++subtaskNumber}`, parentId: parent?.id ?? root.id, requestKey: key() });
          children.set(id, child);
        } else if (event.type === 'subtask:end') {
          const id = event.data.subtaskId;
          const child = children.get(id);
          if (!child) { return; }
          await activity.update({
            id: child.id, expectedVersion: child.version, requestKey: key(),
            patch: { status: event.data.cancelled ? 'cancelled' : event.data.success ? 'completed' : 'failed' },
          });
          children.delete(id);
        }
      });
    },
    pause(info: { reasonCode: string; message?: string; resumable?: boolean }): Promise<void> {
      if (finished) { return queue; }
      finished = true;
      return enqueue(async () => {
        if (!root || !activity) { return; }
        for (const child of children.values()) {
          await activity.update({
            id: child.id, expectedVersion: child.version, requestKey: key(), patch: { status: 'cancelled' },
          });
        }
        const summary = info.message
          ? `${info.message}${info.resumable ? ' (resumable)' : ''}`
          : info.resumable
            ? `Paused (${info.reasonCode}, resumable)`
            : `Paused (${info.reasonCode})`;
        root = await activity.update({
          id: root.id, expectedVersion: root.version, requestKey: key(),
          patch: {
            status: 'paused',
            outcome: info.reasonCode,
            summary,
            progress: { message: summary },
          },
        });
      });
    },
    finish(success: boolean): Promise<void> {
      if (finished) { return queue; }
      finished = true;
      return enqueue(async () => {
        if (!root || !activity) { return; }
        for (const child of children.values()) {
          await activity.update({
            id: child.id, expectedVersion: child.version, requestKey: key(), patch: { status: 'cancelled' },
          });
        }
        await activity.update({
          id: root.id, expectedVersion: root.version, requestKey: key(),
          patch: { status: success ? 'completed' : 'failed' },
        });
      });
    },
  };
}
