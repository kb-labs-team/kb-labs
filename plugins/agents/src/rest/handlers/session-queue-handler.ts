import { defineHandler, PluginError, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { QueueMutationResult } from '../../contracts/index.js';
import { createProjectSessionManager } from '../../core/index.js';
import { publishSession } from '../session-transport.js';
import { RunManager } from '../run-manager.js';
import { SessionControls } from '../session-controls.js';
import { assertAgentCapability, isSecuredMode, resolveCallerUserId } from './operator-gate.js';
import { agentSessionNotFound } from './session-errors.js';

function callerHasPluginsWrite(ctx: PluginContextV3): boolean {
  const caller = ctx.caller;
  if (!caller || typeof caller.hasPermission !== 'function') {
    return false;
  }
  return caller.hasPermission('plugins:write') || caller.hasPermission('*');
}

async function assertSessionAccess(ctx: PluginContextV3, sessionId: string): Promise<void> {
  assertAgentCapability(ctx, 'run');
  const session = await createProjectSessionManager(ctx).loadSession(sessionId);
  if (!session) {
    throw agentSessionNotFound(sessionId);
  }
  if (isSecuredMode(ctx) && !callerHasPluginsWrite(ctx)) {
    const controls = await SessionControls.read(ctx.cwd, sessionId);
    const ownerUserId = controls.ownerUserId;
    const callerUserId = resolveCallerUserId(ctx);
    if (!callerUserId || !ownerUserId || ownerUserId !== callerUserId) {
      throw new PluginError(
        'Only the session owner or a project administrator can modify the message queue for this session.',
        'KB_AUTH_FORBIDDEN',
        { permission: 'plugin:@kb-labs/agents:run' },
      );
    }
  }
}

function validateId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) {
    throw new PluginError(`Invalid ${field}.`, 'KB_RUNTIME_INPUT_INVALID', { field });
  }
  return value;
}

function validateText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 100000) {
    throw new PluginError('A non-empty message is required.', 'KB_RUNTIME_INPUT_INVALID', { field: 'text' });
  }
  return value;
}

function broadcast(ctx: PluginContextV3, sessionId: string, result: QueueMutationResult): QueueMutationResult {
  void publishSession(ctx, sessionId, { kind: 'queue', pendingMessages: result.pendingMessages, queueRevision: result.queueRevision });
  return result;
}

export const enqueueHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<{ id: string; text: string }>): Promise<QueueMutationResult> {
    try {
      const sessionId = validateId((input.params as Record<string, unknown> | undefined)?.sessionId, 'sessionId');
      await assertSessionAccess(ctx, sessionId);
      const id = validateId((input.body as { id?: unknown } | undefined)?.id, 'id');
      const text = validateText((input.body as { text?: unknown } | undefined)?.text);
      const runId = RunManager.getActiveRunId(sessionId, ctx.cwd);
      if (!runId || RunManager.get(runId)?.status !== 'running') {
        const state = await SessionControls.read(ctx.cwd, sessionId);
        return { outcome: 'unavailable', pendingMessages: state.pendingMessages, queueRevision: state.queueRevision };
      }
      return broadcast(ctx, sessionId, await SessionControls.enqueue(ctx.cwd, sessionId, { id, text }, runId));
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export const editHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<{ text: string }>): Promise<QueueMutationResult> {
    try {
      const sessionId = validateId((input.params as Record<string, unknown> | undefined)?.sessionId, 'sessionId');
      await assertSessionAccess(ctx, sessionId);
      const id = validateId((input.params as Record<string, unknown> | undefined)?.id, 'id');
      const text = validateText((input.body as { text?: unknown } | undefined)?.text);
      return broadcast(ctx, sessionId, await SessionControls.edit(ctx.cwd, sessionId, id, text));
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export const deleteHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<void>): Promise<QueueMutationResult> {
    try {
      const sessionId = validateId((input.params as Record<string, unknown> | undefined)?.sessionId, 'sessionId');
      await assertSessionAccess(ctx, sessionId);
      const id = validateId((input.params as Record<string, unknown> | undefined)?.id, 'id');
      return broadcast(ctx, sessionId, await SessionControls.remove(ctx.cwd, sessionId, id));
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
