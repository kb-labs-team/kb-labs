import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { RunManager } from '../run-manager.js';
import { SessionControls } from '../session-controls.js';
import {
  getCachedUnreadCount,
  getUnreadCountCacheEpoch,
  setCachedUnreadCount,
} from '../unread-count-cache.js';
import { describeSession } from '../session-organization.js';
import type { AgentSessionInfo } from '../../contracts/index.js';
import { agentSessionNotFound } from './session-errors.js';

export function validSessionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) { throw new Error('Invalid session ID'); }
  return value;
}
async function requireSession(ctx: PluginContextV3, input: RestInput): Promise<AgentSessionInfo> {
  const id = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
  const session = await createProjectSessionManager(ctx).getSessionInfo(id);
  if (!session) { throw agentSessionNotFound(id); }
  return session;
}
export const organizeHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const session = await requireSession(ctx, input);
    const body = input.body as { name?: unknown; pinned?: unknown; archived?: unknown } | undefined;
    if (!body || (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200)) ||
        (body.pinned !== undefined && typeof body.pinned !== 'boolean') ||
        (body.archived !== undefined && typeof body.archived !== 'boolean')) {
      throw new Error('Invalid session organization');
    }
    await SessionControls.organize(ctx.cwd, session.id, {
      name: typeof body.name === 'string' ? body.name.trim() : undefined,
      pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
      archived: typeof body.archived === 'boolean' ? body.archived : undefined,
    });
    return { session: await describeSession(ctx.cwd, session) };
  },
});
export const readHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const session = await requireSession(ctx, input);
    await SessionControls.organize(ctx.cwd, session.id, { unread: false });
    return { session: await describeSession(ctx.cwd, session) };
  },
});
const UNREAD_SCAN_CONCURRENCY = 16;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index]!);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

export const unreadCountHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    const cached = getCachedUnreadCount(ctx.cwd);
    if (cached !== undefined) {
      return { count: cached };
    }
    const scanStartedAt = Date.now();
    const epoch = getUnreadCountCacheEpoch(ctx.cwd);
    const root = join(ctx.cwd, '.kb', 'agents', 'sessions');
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        setCachedUnreadCount(ctx.cwd, 0, epoch, scanStartedAt);
        return { count: 0 };
      }
      throw error;
    }
    const ids = entries.filter(entry => entry.isDirectory() && /^[a-zA-Z0-9_-]{1,200}$/.test(entry.name)).map(entry => entry.name);
    const states = await mapWithConcurrency(ids, UNREAD_SCAN_CONCURRENCY, (id) => SessionControls.read(ctx.cwd, id));
    const count = states.filter(state => state.unread && !state.archived).length;
    setCachedUnreadCount(ctx.cwd, count, epoch, scanStartedAt);
    return { count };
  },
});

/**
 * Actionable attention count (`S-365.9`): ONLY `waitingApproval`, `failed`, or
 * `interrupted` non-archived sessions — never passive `running` or passive `unread`.
 */
export const attentionCountHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    const root = join(ctx.cwd, '.kb', 'agents', 'sessions');
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return { count: 0, waitingApproval: 0, failed: 0, interrupted: 0 }; }
      throw error;
    }
    const ids = entries.filter(entry => entry.isDirectory() && /^[a-zA-Z0-9_-]{1,200}$/.test(entry.name)).map(entry => entry.name);
    const states = await Promise.all(ids.map(id => SessionControls.read(ctx.cwd, id)));
    let waitingApproval = 0;
    let failed = 0;
    let interrupted = 0;
    for (const state of states) {
      if (state.archived) { continue; }
      if (state.waitingApproval) { waitingApproval++; }
      else if (state.lastRunStatus === 'failed') { failed++; }
      else if (state.activeRunId || state.dispatchingId) {
        const liveStatus = state.activeRunId ? RunManager.get(state.activeRunId)?.status : undefined;
        if (liveStatus !== 'running' && liveStatus !== 'stopping') {
          interrupted++;
        }
      }
    }
    return {
      count: waitingApproval + failed + interrupted,
      waitingApproval,
      failed,
      interrupted,
    };
  },
});
