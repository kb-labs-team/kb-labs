import { defineHandler, PluginError, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { sessionToolApprovals } from '../../core/tools/session-tool-approvals.js';
import { isThreadAccessProfileId, ThreadAccessProfileStore, type ThreadAccessProfileId } from '../../core/tools/access-profile.js';
import { getAgentWorkspace } from '../../workspace/agent-workspace.js';
import { assertAgentCapability, assertHumanOperator, resolveCallerUserId } from './operator-gate.js';

async function resolveSessionScope(ctx: PluginContextV3, sessionId: string): Promise<{ workingDir: string; accessProfile: ThreadAccessProfileId }> {
  const session = await createProjectSessionManager(ctx).loadSession(sessionId);
  let workingDir = session?.workingDir || ctx.cwd;
  if (session?.workspaceOwnerRunId) {
    const isolated = await getAgentWorkspace(session.workspaceOwnerRunId, ctx.cwd, sessionId);
    if (isolated) {
      workingDir = isolated.rootPath;
    }
  }
  const store = new ThreadAccessProfileStore(ctx.cwd, { docs: ctx.platform.documentDatabase });
  const record = await store.get(ctx.tenantId ?? 'local', ctx.projectId ?? ctx.cwd, sessionId);
  const accessProfile = record && isThreadAccessProfileId(record.profileId) ? record.profileId : 'all';
  return { workingDir, accessProfile };
}

export const listSessionApprovalsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertAgentCapability(ctx, 'run');
    const sessionId = (input.params as Record<string, unknown> | undefined)?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new PluginError('Session ID is required.', 'KB_RUNTIME_INPUT_INVALID');
    }
    if (!resolveCallerUserId(ctx)) {
      throw new PluginError('Human operator authentication is required.', 'KB_AUTH_FORBIDDEN', { permission: 'human user session' });
    }
    const scope = await resolveSessionScope(ctx, sessionId);
    const grants = await sessionToolApprovals(ctx, { sessionId, ...scope }).list();
    return { ...grants, accessProfile: scope.accessProfile };
  },
});

export const deleteSessionApprovalsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertAgentCapability(ctx, 'run');
    const sessionId = (input.params as Record<string, unknown> | undefined)?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new PluginError('Session ID is required.', 'KB_RUNTIME_INPUT_INVALID');
    }
    if (!resolveCallerUserId(ctx)) {
      throw new PluginError('Human operator authentication is required.', 'KB_AUTH_FORBIDDEN', { permission: 'human user session' });
    }
    const query = (input.query ?? {}) as Record<string, unknown>;
    const id = typeof query.id === 'string' && query.id ? query.id : undefined;
    const rawKind = query.kind;
    const kind = rawKind === 'edits' || rawKind === 'dev_commands' ? rawKind : undefined;
    const scope = await resolveSessionScope(ctx, sessionId);
    const removed = await sessionToolApprovals(ctx, { sessionId, ...scope }).revoke({ id, kind });
    return { removed };
  },
});
