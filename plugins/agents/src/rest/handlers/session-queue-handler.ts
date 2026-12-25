import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { QueueMutationResult } from '../../contracts/index.js';
import { createProjectSessionManager } from '../../core/index.js';
import { publishSession } from '../session-transport.js';
import { RunManager } from '../run-manager.js';
import { SessionControls } from '../session-controls.js';

async function assertSessionAccess(ctx: PluginContextV3, sessionId: string): Promise<void> {
  const session = await createProjectSessionManager(ctx).loadSession(sessionId);
  if (!session) {
    throw new Error('Session not found');
  }
}

function validateId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) {
    throw new Error('Invalid ID');
  }
  return value;
}
function validateText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 100000) {
    throw new Error('A non-empty message is required');
  }
  return value;
}
function broadcast(ctx: PluginContextV3, sessionId: string, result: QueueMutationResult): QueueMutationResult {
  void publishSession(ctx, sessionId, { kind: 'queue', pendingMessages: result.pendingMessages, queueRevision: result.queueRevision });
  return result;
}

export const enqueueHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<{ id: string; text: string }>): Promise<QueueMutationResult> {
    const sessionId = validateId((input.params as Record<string, unknown> | undefined)?.sessionId);
    await assertSessionAccess(ctx, sessionId);
    const id = validateId((input.body as { id?: unknown } | undefined)?.id);
    const text = validateText((input.body as { text?: unknown } | undefined)?.text);
    const runId = RunManager.getActiveRunId(sessionId, ctx.cwd);
    if (!runId || RunManager.get(runId)?.status !== 'running') {
      const state = await SessionControls.read(ctx.cwd, sessionId);
      return { outcome: 'unavailable', pendingMessages: state.pendingMessages, queueRevision: state.queueRevision };
    }
    return broadcast(ctx, sessionId, await SessionControls.enqueue(ctx.cwd, sessionId, { id, text }, runId));
  },
});

export const editHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<{ text: string }>): Promise<QueueMutationResult> {
    const sessionId = validateId((input.params as Record<string, unknown> | undefined)?.sessionId);
    await assertSessionAccess(ctx, sessionId);
    const id = validateId((input.params as Record<string, unknown> | undefined)?.id);
    const text = validateText((input.body as { text?: unknown } | undefined)?.text);
    return broadcast(ctx, sessionId, await SessionControls.edit(ctx.cwd, sessionId, id, text));
  },
});

export const deleteHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<void>): Promise<QueueMutationResult> {
    const sessionId = validateId((input.params as Record<string, unknown> | undefined)?.sessionId);
    await assertSessionAccess(ctx, sessionId);
    const id = validateId((input.params as Record<string, unknown> | undefined)?.id);
    return broadcast(ctx, sessionId, await SessionControls.remove(ctx.cwd, sessionId, id));
  },
});
