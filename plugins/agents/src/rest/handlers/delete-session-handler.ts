import { defineHandler, PluginError, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { ThreadAccessProfileStore } from '../../core/tools/access-profile.js';
import { RunManager } from '../run-manager.js';
import { SessionControls } from '../session-controls.js';
import { deleteSessionAttachments } from '../attachment-store.js';
import { describeSession } from '../session-organization.js';
import { agentSessionNotFound } from './session-errors.js';
import { validSessionId } from './session-organization-handler.js';
import { isSecuredMode, resolveCallerUserId } from './operator-gate.js';

function callerHasDeleteAdmin(ctx: PluginContextV3): boolean {
  if (!isSecuredMode(ctx)) { return true; }
  const caller = ctx.caller;
  if (!caller || caller.authenticated === false) { return false; }
  if (typeof caller.hasPermission !== 'function') { return false; }
  return caller.hasPermission('plugins:write') || caller.hasPermission('*');
}

function callerHasSessionDeleteCap(ctx: PluginContextV3): boolean {
  if (!isSecuredMode(ctx)) { return true; }
  const caller = ctx.caller;
  if (!caller || caller.authenticated === false) { return false; }
  if (typeof caller.hasPermission !== 'function') { return false; }
  return caller.hasPermission('plugin:@kb-labs/agents:sessions-delete')
    || caller.hasPermission('plugins:write')
    || caller.hasPermission('*');
}

/**
 * Shared authoritative permanent session deletion used by both REST and CLI (`S-493.3–6`, `S-483.7`).
 *
 * - Automation-origin (`workflow` | `trigger`) sessions require `plugins:write` (`project-admin`+).
 * - Manual/CLI sessions require ownership AND `sessions-delete` (or `plugins:write`/`*`).
 * - Atomically reserves the session slot against active runs (`409` if busy).
 * - Removes out-of-checkout access profiles AND both DB + filesystem session/turn state.
 */
export async function deleteAgentSession(
  ctx: PluginContextV3,
  rawSessionId: unknown,
): Promise<{ deleted: boolean; sessionId: string }> {
  const sessionId = validSessionId(rawSessionId);
  const sessionManager = createProjectSessionManager(ctx);
  const existing = await sessionManager.getSessionInfo(sessionId);
  if (!existing) {
    throw agentSessionNotFound(sessionId);
  }

  const described = await describeSession(ctx.cwd, existing);
  const isAutomation = described.origin?.kind === 'workflow' || described.origin?.kind === 'trigger';
  const isAdmin = callerHasDeleteAdmin(ctx);
  const callerId = resolveCallerUserId(ctx);
  const isOwner = Boolean(callerId) && described.ownerUserId === callerId;

  if (isAutomation) {
    if (!isAdmin) {
      throw new PluginError(
        'Automation and workflow sessions are protected audit history and can only be deleted by a project admin.',
        'KB_AUTH_FORBIDDEN',
        { permission: 'plugins:write' },
        'Archive the session or ask a project administrator to remove it.',
      );
    }
  } else if (!isOwner && !isAdmin) {
    throw new PluginError(
      'You can only delete your own sessions unless you hold project admin permissions.',
      'KB_AUTH_FORBIDDEN',
      { permission: 'plugin:@kb-labs/agents:sessions-delete' },
    );
  } else if (!callerHasSessionDeleteCap(ctx)) {
    throw new PluginError(
      'Missing required capability plugin:@kb-labs/agents:sessions-delete.',
      'KB_AUTH_FORBIDDEN',
      { permission: 'plugin:@kb-labs/agents:sessions-delete' },
    );
  }

  // Atomically reserve the session so concurrent runs cannot race deletion (`409`).
  if (!RunManager.reserveSession(ctx.cwd, sessionId)) {
    throw new PluginError(
      'Cannot delete a session while a run is active.',
      'KB_RUNTIME_CONFLICT',
      { sessionId, statusCode: 409 },
      'Stop the running turn first, then delete the session.',
    );
  }

  try {
    const activeRunId = RunManager.getActiveRunId(sessionId, ctx.cwd);
    const controls = await SessionControls.read(ctx.cwd, sessionId);
    const activeStatus = activeRunId ? RunManager.get(activeRunId)?.status : undefined;
    if (
      activeStatus === 'running'
      || activeStatus === 'stopping'
      || (controls.activeRunId && activeStatus !== 'completed' && activeStatus !== 'failed' && activeStatus !== 'stopped')
    ) {
      throw new PluginError(
        'Cannot delete a session while a run is active.',
        'KB_RUNTIME_CONFLICT',
        { sessionId, statusCode: 409 },
        'Stop the running turn first, then delete the session.',
      );
    }

    // Clean up out-of-checkout access profile state (`S-413.3`).
    const profileStore = new ThreadAccessProfileStore(ctx.cwd, { docs: ctx.platform?.documentDatabase });
    await profileStore.delete(ctx.tenantId ?? 'local', ctx.projectId ?? ctx.cwd, sessionId);

    // Cascade-delete out-of-band attachments bound to this session (`S-509.1`).
    await deleteSessionAttachments(ctx.cwd, sessionId);

    // Permanently remove session & turns from both DB and filesystem.
    await sessionManager.deleteSession(sessionId);

    return { deleted: true, sessionId };
  } finally {
    RunManager.releaseSession(ctx.cwd, sessionId);
  }
}

/**
 * DELETE /sessions/:sessionId (`S-493.3–5`, `S-483.7`).
 */
export const deleteSessionHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput): Promise<{ deleted: boolean; sessionId: string }> {
    try {
      return await deleteAgentSession(ctx, (input.params as Record<string, unknown> | undefined)?.sessionId);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default deleteSessionHandler;
