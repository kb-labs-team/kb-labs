import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { SnapshotStorage } from '../../history/index.js';
import { ContextHistory, DEFAULT_CONTEXT_SETTINGS } from '../../core/planning/context-history.js';
import { readContextReport } from '../../core/planning/context-snapshot.js';
import { proposeSessionCompaction, decideSessionCompaction } from '../session-compaction.js';
import { validSessionId } from './session-organization-handler.js';
import { eventUsage, summarizeUsage } from '../session-usage.js';
import { agentSessionNotFound } from './session-errors.js';

async function load(ctx: PluginContextV3, input: RestInput) {
  const params = input.params as Record<string, unknown> | undefined;
  const id = validSessionId(params?.sessionId);
  const manager = createProjectSessionManager(ctx);
  const session = await manager.loadSession(id);
  if (!session) { throw agentSessionNotFound(id); }
  return { id, params, manager, session, turns: await manager.getTurns(id) };
}
export const contextHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const { id } = await load(ctx, input);
    return readContextReport(ctx.cwd, id);
  },
});
export const contextSettingsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const { id } = await load(ctx, input);
    const body = input.body as { autoCompaction?: unknown; threshold?: unknown } | undefined;
    if (typeof body?.autoCompaction !== 'boolean' || typeof body.threshold !== 'number' ||
        !Number.isSafeInteger(body.threshold) || body.threshold < 1000 || body.threshold > 1000000) {
      throw new Error('Provide autoCompaction and a threshold from 1000 to 1000000 tokens.');
    }
    const contextSettings = { autoCompaction: body.autoCompaction, threshold: body.threshold };
    await ContextHistory.settings(ctx.cwd, id, contextSettings);
    return { contextSettings };
  },
});
export const getContextSettingsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const { id } = await load(ctx, input);
    return { contextSettings: (await ContextHistory.read(ctx.cwd, id)).settings ?? DEFAULT_CONTEXT_SETTINGS };
  },
});
export const proposeCompactionHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const id = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
    const instructions = (input.body as { instructions?: unknown } | undefined)?.instructions;
    if (instructions !== undefined && typeof instructions !== 'string') { throw new Error('Invalid instructions'); }
    return proposeSessionCompaction(ctx.cwd, id, instructions, ctx);
  },
});
export const decideCompactionHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const params = input.params as Record<string, unknown> | undefined;
    const id = validSessionId(params?.sessionId);
    const proposalId = validSessionId(params?.proposalId);
    const apply = (input.body as { apply?: unknown } | undefined)?.apply;
    if (typeof apply !== 'boolean') { throw new Error('Provide an apply decision'); }
    return decideSessionCompaction(ctx.cwd, id, proposalId, apply, ctx);
  },
});
export const usageHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const { id, manager } = await load(ctx, input);
    const [events, state] = await Promise.all([manager.getSessionEvents(id), ContextHistory.read(ctx.cwd, id)]);
    const runId = (input.query as { runId?: string } | undefined)?.runId;
    const records = [...eventUsage(events), ...(state.usage ?? [])].filter(item => !runId || item.runId === runId);
    return summarizeUsage(records);
  },
});
export const branchHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const { id, manager, session, turns } = await load(ctx, input);
    const turnId = validSessionId((input.body as { turnId?: unknown } | undefined)?.turnId);
    const target = turns.find(turn => turn.id === turnId);
    if (!target || target.status === 'streaming' || !target.completedAt) { throw new Error('Choose a completed turn to branch from'); }
    const branch = await manager.createSession({
      mode: session.mode, task: session.task, agentId: session.agentId,
      name: (session.name ?? session.task).slice(0, 180) + ' (branch)',
      branchSource: { sessionId: id, turnId },
    });
    const copied = turns.filter(turn => turn.sequence <= target.sequence && turn.status !== 'streaming');
    for (const turn of copied) { await manager.storeTurnSnapshot(branch.id, structuredClone(turn)); }
    const events = (await manager.getSessionEvents(id)).filter(event => event.timestamp <= target.completedAt!);
    const inherited = events.map((event, index) => ({
      ...event, sessionId: branch.id, sessionSeq: index + 1,
      metadata: { ...event.metadata, inheritedFromSessionId: id },
    }));
    if (inherited.length) {
      await fs.writeFile(join(manager.getSessionDir(branch.id), 'events.ndjson'),
        inherited.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8');
    }
    const storage = new SnapshotStorage(ctx.cwd);
    for (const turn of copied) {
      for (const change of turn.metadata.fileChanges ?? []) {
        const snapshot = await storage.loadSnapshot(id, change.changeId);
        if (snapshot) { await storage.saveSnapshot(branch.id, { ...snapshot, sessionId: branch.id }); }
      }
    }
    const summary = (await ContextHistory.read(ctx.cwd, id)).summary;
    if (summary && summary.throughSequence <= target.sequence) {
      await ContextHistory.copySummary(ctx.cwd, branch.id, summary);
    }
    const { ThreadAccessProfileStore, resolveEffectiveThreadProfile } = await import('../../core/tools/access-profile.js');
    const { SessionControls } = await import('../session-controls.js');
    const profileStore = new ThreadAccessProfileStore(ctx.cwd, { docs: ctx.platform?.documentDatabase });
    const parentControls = await SessionControls.read(ctx.cwd, id);
    const parentRecord = await profileStore.get(ctx.tenantId ?? 'local', ctx.projectId ?? ctx.cwd, id);
    const inheritedProfile = resolveEffectiveThreadProfile({
      trustedRecord: parentRecord,
      controlsProfile: parentControls.accessProfileId,
    });
    if (inheritedProfile !== 'all' || parentRecord) {
      await profileStore.set({
        tenantId: ctx.tenantId ?? 'local',
        projectId: ctx.projectId ?? ctx.cwd,
        sessionId: branch.id,
        profileId: inheritedProfile,
        createdByUserId: parentRecord?.createdByUserId,
      });
      await SessionControls.saveAccessProfileDisplay(ctx.cwd, branch.id, inheritedProfile);
    }
    // Never copy vendorSessionBinding to a branched conversation (`S-413.4`).
    return { session: branch };
  },
});
