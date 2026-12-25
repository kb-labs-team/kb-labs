import type { PluginContextV3 } from '@kb-labs/sdk';
import { createProjectSessionManager, SessionManager } from '../core/planning/session-manager.js';
import { ContextHistory } from '../core/planning/context-history.js';
import { summarizeContext } from '../core/planning/context-summary.js';
import { RunManager } from './run-manager.js';
import { SessionControls } from './session-controls.js';

function createManager(root: string, ctx?: PluginContextV3): SessionManager {
  return ctx ? createProjectSessionManager(ctx, root) : new SessionManager(root);
}

/** Reserve the session against a new run while reading or changing its context. */
async function withIdleSession<T>(
  root: string,
  id: string,
  operation: () => Promise<T>,
  ctx?: PluginContextV3,
): Promise<T> {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) { throw new Error('Invalid session ID'); }
  if (!RunManager.reserveSession(root, id)) { throw new Error('The session is active or busy. Wait for the run to finish.'); }
  try {
    const controls = await SessionControls.read(root, id);
    if (controls.activeRunId || controls.dispatchingId) { throw new Error('The session is active or busy. Wait for the run to finish.'); }
    if (!await createManager(root, ctx).loadSession(id)) { throw new Error('Session not found'); }
    return await operation();
  } finally { RunManager.releaseSession(root, id); }
}

export function proposeSessionCompaction(
  root: string,
  id: string,
  instructions = '',
  ctx?: PluginContextV3,
) {
  return withIdleSession(root, id, async () => {
    const turns = await createManager(root, ctx).getTurns(id);
    const proposal = await ContextHistory.propose(root, id, turns, instructions,
      (items, prompt, previous) => summarizeContext(root, id, items, prompt, undefined, previous?.text));
    return { proposalId: proposal.proposalId, summary: proposal.text,
      beforeTokens: proposal.beforeTokens, afterTokens: proposal.afterTokens };
  }, ctx);
}

export function decideSessionCompaction(
  root: string,
  id: string,
  proposalId: string,
  apply: boolean,
  ctx?: PluginContextV3,
) {
  return withIdleSession(root, id, async () => {
    const turns = await createManager(root, ctx).getTurns(id);
    return { applied: await ContextHistory.decide(root, id, proposalId, apply, turns) };
  }, ctx);
}
