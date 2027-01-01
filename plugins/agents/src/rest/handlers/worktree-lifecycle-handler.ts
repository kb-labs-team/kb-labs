import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defineHandler, PluginError, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { getAgentWorkspace, inspectWorkspaceDiff } from '../../workspace/agent-workspace.js';
import { RunManager } from '../run-manager.js';
import { assertAgentCapability } from './operator-gate.js';
import { agentSessionNotFound } from './session-errors.js';
import { validSessionId } from './session-organization-handler.js';

const execFileAsync = promisify(execFile);

/**
 * POST /sessions/:sessionId/worktree/apply (`S-494.7`).
 * Applies the worktree's net diff cleanly onto the target checkout via `git apply --check`,
 * returning `409` with conflicting paths on any conflict (zero half-applied edits).
 */
export const applyWorktreeHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput): Promise<{ applied: boolean; changedFiles: string[] }> {
    try {
      assertAgentCapability(ctx, 'run');
      assertAgentCapability(ctx, 'fs-write');
      const sessionId = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
      const session = await createProjectSessionManager(ctx).loadSession(sessionId);
      if (!session) { throw agentSessionNotFound(sessionId); }
      if (!session.workspaceOwnerRunId) {
        throw new PluginError('This session does not use an isolated worktree.', 'KB_RUNTIME_INPUT_INVALID', { sessionId });
      }
      if (!RunManager.reserveSession(ctx.cwd, sessionId)) {
        throw new PluginError('Cannot modify or apply a worktree while a run is active.', 'KB_RUNTIME_CONFLICT', { sessionId, statusCode: 409 });
      }
      try {
        const workspace = await getAgentWorkspace(session.workspaceOwnerRunId, ctx.cwd, sessionId);
        if (!workspace) {
          throw new PluginError('Isolated worktree is unavailable.', 'KB_RUNTIME_RESOURCE_NOT_FOUND', { sessionId });
        }

        const { diff, changedFiles } = await inspectWorkspaceDiff(workspace);
        if (!diff.trim()) {
          return { applied: true, changedFiles: [] };
        }

        // Check cleanly before mutating target checkout.
        try {
          await new Promise<void>((resolveCheck, rejectCheck) => {
            const child = execFile('git', ['-C', workspace.projectRoot, 'apply', '--check', '-'], (err, _stdout, stderr) => {
              if (err) { rejectCheck(new Error(stderr || err.message)); }
              else { resolveCheck(); }
            });
            child.stdin?.end(diff);
          });
        } catch (checkError) {
          throw new PluginError(
            `Worktree changes conflict with the target branch: ${checkError instanceof Error ? checkError.message.trim() : String(checkError)}`,
            'KB_RUNTIME_CONFLICT',
            { sessionId, statusCode: 409, changedFiles },
            'Resolve conflicting edits on the target branch or inspect the diff before applying again.',
          );
        }

        await new Promise<void>((resolveApply, rejectApply) => {
          const child = execFile('git', ['-C', workspace.projectRoot, 'apply', '-'], (err, _stdout, stderr) => {
            if (err) { rejectApply(new Error(stderr || err.message)); }
            else { resolveApply(); }
          });
          child.stdin?.end(diff);
        });

        return { applied: true, changedFiles };
      } finally {
        RunManager.releaseSession(ctx.cwd, sessionId);
      }
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

/**
 * DELETE /sessions/:sessionId/worktree (`S-494.7`).
 * Discards the isolated Git worktree while preserving read-only session history.
 */
export const discardWorktreeHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput): Promise<{ discarded: boolean; sessionId: string }> {
    try {
      assertAgentCapability(ctx, 'run');
      const sessionId = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
      const session = await createProjectSessionManager(ctx).loadSession(sessionId);
      if (!session) { throw agentSessionNotFound(sessionId); }
      if (!session.workspaceOwnerRunId) {
        return { discarded: false, sessionId };
      }
      if (!RunManager.reserveSession(ctx.cwd, sessionId)) {
        throw new PluginError('Cannot discard a worktree while a run is active.', 'KB_RUNTIME_CONFLICT', { sessionId, statusCode: 409 });
      }
      try {
        const workspace = await getAgentWorkspace(session.workspaceOwnerRunId, ctx.cwd, sessionId);
        if (workspace) {
          await execFileAsync('git', ['-C', workspace.projectRoot, 'worktree', 'remove', '--force', workspace.rootPath]);
        }
        return { discarded: true, sessionId };
      } finally {
        RunManager.releaseSession(ctx.cwd, sessionId);
      }
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default applyWorktreeHandler;
