/**
 * Integration tests for `Edit & Rerun` on user turns (`S-509.3`).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { createInMemoryDocumentDatabase, mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProjectSessionManager } from '../../core/index.js';
import { ContextHistory } from '../../core/planning/context-history.js';
import { RunManager } from '../run-manager.js';
import { SessionControls } from '../session-controls.js';
import runHandler from './run-handler.js';
import { editRerunTurnHandler } from './edit-rerun-turn-handler.js';

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-m4-edit-rerun-'));
  temps.push(dir);
  return dir;
}

function makeCtx(cwd: string, db = createInMemoryDocumentDatabase()): PluginContextV3 {
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    platform: { logger: mockLogger(), documentDatabase: db },
    runtime: {},
  } as unknown as PluginContextV3;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('edit-rerun-turn-handler (S-509.3)', () => {
  it('truncates turns >= target sequence from FS + DB, clears summary & vendorSessionBinding, preserves workspace edits, and rejects conflicts/automation/assistant turns', async () => {
    const cwd = makeDir();
    const db = createInMemoryDocumentDatabase();
    const ctx = makeCtx(cwd, db);
    const manager = createProjectSessionManager(ctx);
    const session = await manager.createSession({ mode: 'execute', task: 'Initial task', agentId: 'orchestrator' });

    const u1 = await manager.createUserTurn(session.id, 'First prompt', 'run-1');
    const a1 = {
      id: 'turn-run-1-assistant',
      type: 'assistant' as const,
      sequence: 2,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed' as const,
      steps: [{ type: 'text' as const, id: 's1', timestamp: new Date().toISOString(), role: 'assistant' as const, content: 'First answer' }],
      metadata: { agentId: 'orchestrator', runId: 'run-1' },
    };
    await manager.storeTurnSnapshot(session.id, a1);
    const u2 = await manager.createUserTurn(session.id, 'Second prompt', 'run-2');
    const a2 = {
      id: 'turn-run-2-assistant',
      type: 'assistant' as const,
      sequence: 4,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed' as const,
      steps: [{ type: 'text' as const, id: 's2', timestamp: new Date().toISOString(), role: 'assistant' as const, content: 'Second answer' }],
      metadata: { agentId: 'orchestrator', runId: 'run-2' },
    };
    await manager.storeTurnSnapshot(session.id, a2);

    // Seed workspace file, context summary through seq 3, and vendorSessionBinding.
    const workspaceFile = join(cwd, 'edited.txt');
    writeFileSync(workspaceFile, 'keep-my-work\n', 'utf8');
    await ContextHistory.copySummary(cwd, session.id, { text: 'old summary', throughSequence: 3 });
    await SessionControls.saveVendorSessionBinding(cwd, session.id, {
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      userId: 'local-operator',
      sessionId: session.id,
      vendorId: 'codex',
      vendorSessionId: 'vs_old_123',
      workspaceId: 'checkout',
      canonicalCwd: cwd,
      profileId: 'all',
      policyRevision: 1,
    });

    // Reject assistant turn.
    await expect(
      editRerunTurnHandler.execute(ctx, { params: { sessionId: session.id, turnId: a2.id }, body: { task: 'nope' } }),
    ).rejects.toThrow(/Only user turns/i);

    // Reject missing turn.
    await expect(
      editRerunTurnHandler.execute(ctx, { params: { sessionId: session.id, turnId: 'turn-missing' }, body: { task: 'nope' } }),
    ).rejects.toThrow(/not found/i);

    // Reject while run is active with canonical HTTP 409 KB_ACTIVITY_CONFLICT (never 500).
    expect(RunManager.reserveSession(cwd, session.id)).toBe(true);
    try {
      await expect(
        editRerunTurnHandler.execute(ctx, { params: { sessionId: session.id, turnId: u2.id }, body: { task: 'busy' } }),
      ).rejects.toSatisfy((err: unknown) => {
        const env = toErrorEnvelope(err);
        return err instanceof PluginError && err.statusCode === 409 && env.code === 'KB_ACTIVITY_CONFLICT';
      });
    } finally {
      RunManager.releaseSession(cwd, session.id);
    }

    // Secured non-owner CANNOT edit and rerun another user's session (403).
    await SessionControls.saveProvenance(cwd, session.id, { ownerUserId: 'usr_owner', origin: { kind: 'studio' } });
    const otherCtx = {
      ...ctx,
      hostContext: { securedMode: true, authContext: { source: 'browser-session', userId: 'usr_other' } },
      caller: {
        authenticated: true,
        userId: 'usr_other',
        permissions: ['plugin:@kb-labs/agents:run'],
        hasPermission: (p: string) => p === 'plugin:@kb-labs/agents:run',
      },
    } as unknown as PluginContextV3;
    await expect(
      editRerunTurnHandler.execute(otherCtx, { params: { sessionId: session.id, turnId: u2.id }, body: { task: 'hijack' } }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN');

    // Invalid contextRef preflight MUST fail without truncating turns or clearing vendorSessionBinding.
    await expect(
      editRerunTurnHandler.execute(ctx, {
        params: { sessionId: session.id, turnId: u2.id },
        body: { task: 'bad ref', contextRefs: [{ kind: 'file', value: '.env' }] },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN');
    expect((await manager.getTurns(session.id)).length).toBe(4);
    expect((await SessionControls.read(cwd, session.id)).vendorSessionBinding).toBeDefined();

    // Seed events.ndjson with early + late events to prove truncation drops deleted-branch events.
    const eventsPath = join(manager.getSessionDir(session.id), 'events.ndjson');
    const oldTs = new Date(Date.parse(a1.completedAt) - 1000).toISOString();
    const lateTs = new Date(Date.parse(a2.completedAt) + 1000).toISOString();
    writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: 'agent:start', timestamp: oldTs, sessionId: session.id, sessionSeq: 1, runId: 'run-1', data: {} }),
        JSON.stringify({ type: 'agent:start', timestamp: lateTs, sessionId: session.id, sessionSeq: 2, runId: 'run-2', data: {} }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Intercept runHandler; release pre-reserved session inside mock just like real runHandler does.
    const runSpy = vi.spyOn(runHandler, 'execute').mockImplementation(async (_ctx, input) => {
      try {
        const created = await manager.createUserTurn(session.id, (input.body as { task: string }).task, 'run-3');
        return {
          runId: 'run-3',
          sessionId: session.id,
          eventsPath: `/v1/ws/plugins/agents/session/${session.id}`,
          status: 'started',
          startedAt: new Date().toISOString(),
          userTurn: created,
        };
      } finally {
        RunManager.releaseSession(cwd, session.id);
      }
    });

    const result = await editRerunTurnHandler.execute(ctx, {
      params: { sessionId: session.id, turnId: u2.id },
      body: { task: 'Edited second prompt' },
    });

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(result.truncatedTurns).toBe(2);
    expect(result.runId).toBe('run-3');
    expect(result.userTurn.sequence).toBe(3);

    const remaining = await manager.getTurns(session.id);
    expect(remaining.map((t) => t.id)).toEqual([u1.id, a1.id, 'turn-run-3-user']);

    const controlsAfter = await SessionControls.read(cwd, session.id);
    expect(controlsAfter.vendorSessionBinding).toBeUndefined();

    const histAfter = await ContextHistory.read(cwd, session.id);
    expect(histAfter.summary).toBeUndefined();

    // Workspace file preserved, events.ndjson truncated to run-1 only.
    expect(readFileSync(workspaceFile, 'utf8')).toBe('keep-my-work\n');
    expect(existsSync(eventsPath)).toBe(true);
    const remainingEvents = readFileSync(eventsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { runId: string });
    expect(remainingEvents.map((e) => e.runId)).toEqual(['run-1']);

    // Automation session is rejected (403).
    const autoSession = await manager.createSession({ mode: 'execute', task: 'Auto', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, autoSession.id, { origin: { kind: 'workflow' } });
    const autoU = await manager.createUserTurn(autoSession.id, 'Auto prompt', 'run-auto');
    await expect(
      editRerunTurnHandler.execute(ctx, { params: { sessionId: autoSession.id, turnId: autoU.id }, body: { task: 'hack' } }),
    ).rejects.toThrow(/read-only/i);

    // Real runHandler early preflight failure MUST release pre-reserved session lock (no deadlock).
    runSpy.mockRestore();
    const lockSession = await manager.createSession({ mode: 'execute', task: 'Lock check', agentId: 'orchestrator' });
    const lockU = await manager.createUserTurn(lockSession.id, 'Initial', 'run-lock-1');
    await expect(
      editRerunTurnHandler.execute(ctx, {
        params: { sessionId: lockSession.id, turnId: lockU.id },
        body: { task: 'Trigger early throw', backendId: 'invalid-backend' as never },
      }),
    ).rejects.toThrow(/Invalid execution backend/i);
    expect(RunManager.reserveSession(cwd, lockSession.id)).toBe(true);
    RunManager.releaseSession(cwd, lockSession.id);
  });
});
