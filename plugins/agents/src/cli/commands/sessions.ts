/**
 * CLI session lifecycle commands (`S-493.6`, `S-485.7`).
 * Keeps `kb agent history list` strictly for file-change history.
 */

import { defineCommand, PluginError, type CommandResult, type PluginCommandContextV3, type PluginContextV3 } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../../rest/session-controls.js';
import { describeSession } from '../../rest/session-organization.js';
import { deleteAgentSession } from '../../rest/handlers/delete-session-handler.js';

type SessionsListFlags = {
  origin?: string;
  status?: string;
  archived?: boolean;
  limit?: number;
  json?: boolean;
};

type SessionTargetFlags = {
  'session-id'?: string;
  sessionId?: string;
  yes?: boolean;
  json?: boolean;
};

function readFlags<T>(input: T): T {
  const carrier = input as { flags?: T };
  return carrier.flags && typeof carrier.flags === 'object' ? carrier.flags : input;
}

function getSessionId(flags: SessionTargetFlags): string | undefined {
  return flags['session-id'] ?? flags.sessionId;
}

export const sessionsListCommand = defineCommand({
  id: 'agent:sessions:list',
  description: 'List agent sessions with optional origin/status/archived filters',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: SessionsListFlags): Promise<CommandResult<unknown>> {
      const flags = readFlags(input);
      const manager = createProjectSessionManager(ctx);
      const result = await manager.listSessions({});
      let sessions = await Promise.all(result.sessions.map(session => describeSession(ctx.cwd, session)));
      if (flags.origin) {
        sessions = sessions.filter(s => s.origin?.kind === flags.origin);
      }
      if (flags.status) {
        sessions = sessions.filter(s => s.runStatus === flags.status || s.status === flags.status);
      }
      if (typeof flags.archived === 'boolean') {
        sessions = sessions.filter(s => Boolean(s.archived) === flags.archived);
      }
      sessions.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActivityAt.localeCompare(a.lastActivityAt));
      const limit = flags.limit && flags.limit > 0 ? flags.limit : 50;
      const sliced = sessions.slice(0, limit);
      const payload = { sessions: sliced, total: sessions.length };
      if (!flags.json) {
        for (const s of sliced) {
          ctx.ui.write(`${s.id}\t${s.origin?.kind ?? 'studio'}\t${s.runStatus ?? s.status}\t${s.name ?? s.task ?? ''}\n`);
        }
      }
      return payload;
    },
  },
});

export const sessionsShowCommand = defineCommand({
  id: 'agent:sessions:show',
  description: 'Show details for one agent session',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: SessionTargetFlags): Promise<CommandResult<unknown>> {
      const flags = readFlags(input);
      const sessionId = getSessionId(flags);
      if (!sessionId) {
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Missing --session-id.', hint: 'Pass `--session-id <id>`.' } };
      }
      const manager = createProjectSessionManager(ctx);
      const info = await manager.getSessionInfo(sessionId);
      if (!info) {
        return { ok: false, error: { code: 'KB_SESSION_NOT_FOUND', message: `Session "${sessionId}" was not found.` } };
      }
      const described = await describeSession(ctx.cwd, info);
      if (!flags.json) {
        ctx.ui.write(`${described.id} · ${described.origin?.kind ?? 'studio'} · ${described.runStatus ?? described.status}\n${described.name ?? described.task ?? ''}\n`);
      }
      return { session: described };
    },
  },
});

export const sessionsArchiveCommand = defineCommand({
  id: 'agent:sessions:archive',
  description: 'Archive an agent session',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: SessionTargetFlags): Promise<CommandResult<unknown>> {
      const flags = readFlags(input);
      const sessionId = getSessionId(flags);
      if (!sessionId) {
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Missing --session-id.' } };
      }
      await SessionControls.organize(ctx.cwd, sessionId, { archived: true });
      return { archived: true, sessionId };
    },
  },
});

export const sessionsRestoreCommand = defineCommand({
  id: 'agent:sessions:restore',
  description: 'Restore an archived agent session',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: SessionTargetFlags): Promise<CommandResult<unknown>> {
      const flags = readFlags(input);
      const sessionId = getSessionId(flags);
      if (!sessionId) {
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Missing --session-id.' } };
      }
      await SessionControls.organize(ctx.cwd, sessionId, { archived: false });
      return { restored: true, sessionId };
    },
  },
});

export const sessionsDeleteCommand = defineCommand({
  id: 'agent:sessions:delete',
  description: 'Delete an owned studio/cli agent session',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: SessionTargetFlags): Promise<CommandResult<unknown>> {
      const flags = readFlags(input);
      const sessionId = getSessionId(flags);
      if (!sessionId) {
        return { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Missing --session-id.' } };
      }
      if (!flags.yes) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: 'Confirmation required to delete a session.',
            hint: 'Re-run with `--yes` to confirm permanent deletion.',
          },
        };
      }
      try {
        return await deleteAgentSession(ctx as unknown as PluginContextV3, sessionId);
      } catch (err) {
        if (err instanceof PluginError) {
          return {
            ok: false,
            error: {
              code: err.code,
              message: err.message,
              ...(err.hint ? { hint: err.hint } : {}),
            },
          };
        }
        throw err;
      }
    },
  },
});

export default sessionsListCommand;
