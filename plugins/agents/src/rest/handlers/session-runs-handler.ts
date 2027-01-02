import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { resolveLiveSessionRun } from '../session-transport.js';
import { SessionControls } from '../session-controls.js';
import { buildRunTree, findRunNode } from '../run-tree.js';
import { validSessionId } from './session-organization-handler.js';
import { assertAgentCapability } from './operator-gate.js';
import { agentRunNotFound, agentSessionNotFound, invalidRunNodeId } from './session-errors.js';

const RUN_NODE_ID_RE = /^[a-zA-Z0-9_.:-]{1,200}$/;

export function validRunNodeId(value: unknown): string {
  if (typeof value !== 'string' || !RUN_NODE_ID_RE.test(value) || value.includes('..')) {
    throw invalidRunNodeId(value);
  }
  return value;
}

async function load(ctx: PluginContextV3, input: RestInput) {
  assertAgentCapability(ctx, 'read');
  const params = input.params as Record<string, unknown> | undefined;
  const sessionId = validSessionId(params?.sessionId);
  const manager = createProjectSessionManager(ctx);
  if (!await manager.loadSession(sessionId)) {
    throw agentSessionNotFound(sessionId);
  }
  const events = await manager.getSessionEvents(sessionId);
  const controls = await SessionControls.read(ctx.cwd, sessionId);
  const live = await resolveLiveSessionRun(ctx, sessionId, controls.activeRunId);
  const runs = buildRunTree(events, live?.runId);
  return { params, events, runs };
}

export const listRunsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    try {
      const { runs } = await load(ctx, input);
      return { runs };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export const getRunHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    try {
      const { params, events, runs } = await load(ctx, input);
      const id = validRunNodeId(params?.agentId);
      const run = findRunNode(runs, id);
      if (!run) {
        throw agentRunNotFound(id);
      }
      return { run, events: events.filter(event => event.agentId === id) };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
