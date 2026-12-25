import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../session-controls.js';
import { describeSession } from '../session-organization.js';
import type { AgentSessionInfo } from '../../contracts/index.js';

export function validSessionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) { throw new Error('Invalid session ID'); }
  return value;
}
async function requireSession(ctx: PluginContextV3, input: RestInput): Promise<AgentSessionInfo> {
  const id = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
  const session = await createProjectSessionManager(ctx).getSessionInfo(id);
  if (!session) { throw new Error('Session not found'); }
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
export const unreadCountHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    const root = join(ctx.cwd, '.kb', 'agents', 'sessions');
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return { count: 0 }; }
      throw error;
    }
    const ids = entries.filter(entry => entry.isDirectory() && /^[a-zA-Z0-9_-]{1,200}$/.test(entry.name)).map(entry => entry.name);
    const states = await Promise.all(ids.map(id => SessionControls.read(ctx.cwd, id)));
    return { count: states.filter(state => state.unread && !state.archived).length };
  },
});
