/**
 * Shared secured-mode session ownership & automation-origin guard (`S-509`).
 *
 * Enforces capability check, session existence (`404`), optional automation
 * read-only rejection (`403`), and authoritative `SessionControls.ownerUserId`
 * matching in secured mode (never falling back to synthetic `'local-admin'`).
 */

import { PluginError, type PluginContextV3 } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../session-controls.js';
import { assertAgentCapability, isSecuredMode, resolveCallerUserId } from './operator-gate.js';
import { agentSessionNotFound } from './session-errors.js';

export function callerIsSessionAdmin(ctx: PluginContextV3): boolean {
  const caller = ctx.caller;
  if (!caller || caller.authenticated === false || typeof caller.hasPermission !== 'function') {
    return false;
  }
  return caller.hasPermission('plugins:write') || caller.hasPermission('*');
}

export async function assertSessionAccess(
  ctx: PluginContextV3,
  sessionId: string,
  options: {
    capability: 'read' | 'run';
    allowAutomation?: boolean;
    actionLabel: string;
  },
) {
  assertAgentCapability(ctx, options.capability);
  const session = await createProjectSessionManager(ctx).loadSession(sessionId);
  if (!session) {
    throw agentSessionNotFound(sessionId);
  }
  const controls = await SessionControls.read(ctx.cwd, sessionId);
  const isAutomation = controls.origin?.kind === 'workflow' || controls.origin?.kind === 'trigger';

  if (isAutomation && !options.allowAutomation) {
    throw new PluginError(
      'Automation sessions are read-only audit history. Use Continue in chat to start an editable session.',
      'KB_AUTH_FORBIDDEN',
      { permission: 'session:handoff' },
    );
  }

  if (isSecuredMode(ctx) && !callerIsSessionAdmin(ctx)) {
    if (!(isAutomation && options.allowAutomation && options.capability === 'read')) {
      const callerUserId = resolveCallerUserId(ctx);
      const ownerUserId = controls.ownerUserId;
      if (!callerUserId || !ownerUserId || ownerUserId !== callerUserId) {
        throw new PluginError(
          `Only the session owner or a project administrator can ${options.actionLabel}.`,
          'KB_AUTH_FORBIDDEN',
          { permission: `plugin:@kb-labs/agents:${options.capability}` },
        );
      }
    }
  }

  return { session, controls, isAutomation };
}
