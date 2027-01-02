/**
 * GET /sessions/search?q=<query>&archived=<bool>&limit=<n>
 *
 * Full-history server-side search across session titles, tasks, and persisted
 * user/assistant messages with secret-redacted matching and snippets (`S-509.5`).
 *
 * Security invariants:
 * - Enforces `plugin:@kb-labs/agents:read`
 * - Fails closed in secured mode on missing/empty authoritative `controls.ownerUserId`
 * - Redacts ALL text BEFORE substring matching (no boolean secret search oracle)
 * - Returns redacted `name`, `task`, and `matchSnippet`
 */

import { PluginError, defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  publicAssistantTextSteps,
  type SearchSessionsResponse,
  type SessionSearchMatch,
  type Turn,
} from '../../contracts/index.js';
import { redactSecrets } from '../../backends/redactor.js';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../session-controls.js';
import { assertAgentCapability, isSecuredMode, resolveCallerUserId } from './operator-gate.js';
import { callerIsSessionAdmin } from './session-access.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_QUERY_LEN = 200;
const SNIPPET_RADIUS = 60;
const SEARCH_CONCURRENCY = 8;

function extractSnippet(redactedText: string, queryLower: string): string {
  const flat = redactedText.replace(/\s+/g, ' ').trim();
  if (!flat) {
    return '';
  }
  const idx = flat.toLowerCase().indexOf(queryLower);
  if (idx < 0) {
    return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat;
  }
  const start = Math.max(0, idx - SNIPPET_RADIUS);
  const end = Math.min(flat.length, idx + queryLower.length + SNIPPET_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

function turnSearchableRedactedText(turn: Turn): string {
  let raw = '';
  if (turn.type === 'user') {
    raw = turn.steps
      .filter((step): step is Extract<Turn['steps'][number], { type: 'text' }> => step.type === 'text')
      .map((step) => step.content)
      .join('\n');
  } else if (turn.type === 'assistant') {
    raw = publicAssistantTextSteps(turn)
      .map((step) => step.content)
      .join('\n');
  }
  return raw ? redactSecrets(raw) : '';
}

function callerCanSeeSession(
  ctx: PluginContextV3,
  controls: { ownerUserId?: string; origin?: { kind?: string } },
): boolean {
  if (!isSecuredMode(ctx)) {
    return true;
  }
  const caller = ctx.caller;
  if (!caller || caller.authenticated === false) {
    return false;
  }
  if (callerIsSessionAdmin(ctx)) {
    return true;
  }
  const isAutomation = controls.origin?.kind === 'workflow' || controls.origin?.kind === 'trigger';
  if (isAutomation) {
    return true;
  }
  const callerId = resolveCallerUserId(ctx);
  // Fail closed: require non-empty authoritative controls.ownerUserId matching caller.
  return Boolean(callerId && controls.ownerUserId && controls.ownerUserId === callerId);
}

export const searchSessionsHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, { q?: string; archived?: string; limit?: string }>,
  ): Promise<SearchSessionsResponse> {
    try {
      assertAgentCapability(ctx, 'read');
      const query = (input.query ?? {}) as { q?: string; archived?: string; limit?: string };
      const rawQ = typeof query.q === 'string' ? query.q.trim() : '';
      if (!rawQ) {
        throw new PluginError('Query parameter "q" must not be empty.', 'KB_RUNTIME_INPUT_INVALID', { field: 'q' });
      }
      if (rawQ.length > MAX_QUERY_LEN) {
        throw new PluginError(
          `Query parameter "q" must not exceed ${MAX_QUERY_LEN} characters.`,
          'KB_RUNTIME_INPUT_INVALID',
          { field: 'q' },
        );
      }

      const queryLower = rawQ.toLowerCase();
      const archivedFilter = query.archived === 'true' ? true : query.archived === 'false' ? false : undefined;
      const parsedLimit = query.limit !== undefined ? Number(query.limit) : DEFAULT_LIMIT;
      const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
        ? Math.min(Math.floor(parsedLimit), MAX_LIMIT)
        : DEFAULT_LIMIT;

      const sessionManager = createProjectSessionManager(ctx);
      const list = await sessionManager.listSessions();
      const matches: SessionSearchMatch[] = [];

      const searchOne = async (session: (typeof list.sessions)[number]): Promise<SessionSearchMatch | null> => {
        const controls = await SessionControls.read(ctx.cwd, session.id);
        if (!callerCanSeeSession(ctx, controls)) {
          return null;
        }
        const isArchived = Boolean(controls.archived);
        if (archivedFilter !== undefined && isArchived !== archivedFilter) {
          return null;
        }

        const hasCustomTitle = Boolean(controls.name && controls.name.trim());
        const safeCustomTitle = hasCustomTitle ? redactSecrets(controls.name!.trim()) : '';
        const safeDisplayName = safeCustomTitle || redactSecrets(session.name ?? session.task ?? '');
        const safeTask = redactSecrets(session.task ?? '');

        if (safeCustomTitle && safeCustomTitle.toLowerCase().includes(queryLower)) {
          const titleLower = safeCustomTitle.toLowerCase();
          const score = titleLower === queryLower ? 100 : titleLower.startsWith(queryLower) ? 90 : 80;
          return {
            sessionId: session.id,
            name: safeDisplayName,
            task: safeTask,
            archived: isArchived,
            pinned: Boolean(controls.pinned),
            lastActivityAt: session.lastActivityAt,
            matchField: 'title',
            matchSnippet: extractSnippet(safeCustomTitle, queryLower),
            score,
          };
        }

        if (safeTask.toLowerCase().includes(queryLower)) {
          return {
            sessionId: session.id,
            name: safeDisplayName,
            task: safeTask,
            archived: isArchived,
            pinned: Boolean(controls.pinned),
            lastActivityAt: session.lastActivityAt,
            matchField: 'task',
            matchSnippet: extractSnippet(safeTask, queryLower),
            score: 60,
          };
        }

        const turns = await sessionManager.getTurns(session.id);
        for (let i = turns.length - 1; i >= 0; i--) {
          const turn = turns[i]!;
          const safeText = turnSearchableRedactedText(turn);
          if (safeText && safeText.toLowerCase().includes(queryLower)) {
            return {
              sessionId: session.id,
              name: safeDisplayName,
              task: safeTask,
              archived: isArchived,
              pinned: Boolean(controls.pinned),
              lastActivityAt: session.lastActivityAt,
              matchField: 'message',
              matchSnippet: extractSnippet(safeText, queryLower),
              turnId: turn.id,
              score: 40,
            };
          }
        }
        return null;
      };

      for (let i = 0; i < list.sessions.length; i += SEARCH_CONCURRENCY) {
        const batch = list.sessions.slice(i, i + SEARCH_CONCURRENCY);
        const results = await Promise.all(batch.map(searchOne));
        for (const item of results) {
          if (item) {
            matches.push(item);
          }
        }
      }

      matches.sort(
        (a, b) => b.score - a.score
          || Number(b.pinned) - Number(a.pinned)
          || b.lastActivityAt.localeCompare(a.lastActivityAt),
      );
      const total = matches.length;
      return {
        query: rawQ,
        matches: matches.slice(0, limit),
        total,
        truncated: total > limit,
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default searchSessionsHandler;
