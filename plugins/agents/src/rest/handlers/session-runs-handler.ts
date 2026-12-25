import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { resolveLiveSessionRun } from '../session-transport.js';
import { SessionControls } from '../session-controls.js';
import { buildRunTree, findRunNode } from '../run-tree.js';
import { validSessionId } from './session-organization-handler.js';

async function load(ctx: PluginContextV3, input: RestInput) {
  const params = input.params as Record<string, unknown> | undefined;
  const sessionId = validSessionId(params?.sessionId);
  const manager = createProjectSessionManager(ctx);
  if (!await manager.loadSession(sessionId)) { throw new Error('Session not found'); }
  const events = await manager.getSessionEvents(sessionId);
  const controls = await SessionControls.read(ctx.cwd, sessionId);
  const live = await resolveLiveSessionRun(ctx, sessionId, controls.activeRunId);
  const runs = buildRunTree(events, live?.runId);
  return { params, events, runs };
}
export const listRunsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const { runs } = await load(ctx, input);
    return { runs };
  },
});
export const getRunHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const { params, events, runs } = await load(ctx, input);
    const id = validSessionId(params?.agentId);
    const run = findRunNode(runs, id);
    if (!run) { throw new Error('Agent run not found'); }
    return { run, events: events.filter(event => event.agentId === id) };
  },
});
