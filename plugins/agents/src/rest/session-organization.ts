import { RunManager } from './run-manager.js';
import { SessionControls } from './session-controls.js';
import type { AgentSessionInfo } from '../contracts/index.js';
import { DEFAULT_MODEL_SETTINGS } from '../model-routing.js';

export async function describeSession(root: string, session: AgentSessionInfo): Promise<AgentSessionInfo> {
  const state = await SessionControls.read(root, session.id);
  const runId = RunManager.getActiveRunId(session.id, root);
  const status = runId ? RunManager.get(runId)?.status : undefined;
  const effectiveOrigin = state.origin ?? session.origin ?? { kind: 'studio' as const };
  const effectiveOwner = state.ownerUserId ?? session.ownerUserId ?? 'local-admin';
  return {
    ...session,
    name: state.name ?? session.name,
    ownerUserId: effectiveOwner,
    origin: effectiveOrigin,
    ...(state.parentSessionId ? { parentSessionId: state.parentSessionId } : {}),
    ...(state.waitingApproval ? { waitingApproval: true } : {}),
    pinned: state.pinned ?? false,
    archived: state.archived ?? false,
    unread: state.unread ?? false,
    modelSettings: state.modelSettings ?? DEFAULT_MODEL_SETTINGS,
    ...(state.backendId ? { backendId: state.backendId } : {}),
    ...(state.backendModel ? { backendModel: state.backendModel } : {}),
    ...(state.backendEffort ? { backendEffort: state.backendEffort } : {}),
    ...(state.accessProfileId ? { accessProfileId: state.accessProfileId } : {}),
    runStatus: status === 'running' || status === 'stopping' ? status :
      state.activeRunId || state.dispatchingId ? 'interrupted' : state.lastRunStatus,
  };
}
