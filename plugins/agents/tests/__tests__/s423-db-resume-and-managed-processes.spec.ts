import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BaseDocument, PluginContextV3 } from '@kb-labs/sdk';
import { createTestContext, InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { manifest } from '../../src/manifest.js';
import { createProjectSessionManager, SessionManager } from '../../src/core/planning/session-manager.js';
import {
  createProjectManagedProcessStore,
  ManagedProcessStore,
  trackManagedProcessExecution,
} from '../../src/core/managed-processes.js';
import { createShellExecTool } from '../../src/tools/tools/execution/shell.js';
import getSessionHandler from '../../src/rest/handlers/get-session-handler.js';
import type { Turn } from '../../src/contracts/index.js';

interface StoredTurnDoc extends BaseDocument {
  sessionId: string;
}

function makeTurn(overrides: Partial<Turn> & Pick<Turn, 'id' | 'type' | 'sequence' | 'status'>): Turn {
  const now = new Date().toISOString();
  return {
    startedAt: now,
    completedAt: overrides.status === 'streaming' ? null : now,
    steps: [
      {
        type: 'text',
        id: `step-${overrides.id}`,
        timestamp: now,
        content: overrides.type === 'user' ? 'run task' : 'done',
        role: overrides.type === 'user' ? 'user' : 'assistant',
      },
    ],
    metadata: { agentId: overrides.type === 'user' ? 'user' : 'agent-1' },
    ...overrides,
  };
}

describe('S-423.1 DB-backed resumable sessions and managed process sleep leases', () => {
  let nodeADir: string;
  let nodeBDir: string;
  let db: InMemoryDocumentDatabase;

  beforeEach(() => {
    nodeADir = mkdtempSync(join(tmpdir(), 'kb-agents-node-a-'));
    nodeBDir = mkdtempSync(join(tmpdir(), 'kb-agents-node-b-'));
    db = new InMemoryDocumentDatabase();
  });

  afterEach(() => {
    rmSync(nodeADir, { recursive: true, force: true });
    rmSync(nodeBDir, { recursive: true, force: true });
  });

  // case: S-367.11
  it.each([undefined, '_platform', '_default'])('isolates local CLI histories with project scope %s', async (projectId) => {
    const { ctx, cleanup } = createTestContext({ cwd: nodeADir, host: 'cli', platform: { documentDatabase: db } });
    try {
      const local = { ...ctx, projectId, tenantId: 'local' } as PluginContextV3;
      const sessionId = 'local-session';
      const first = createProjectSessionManager(local, nodeADir);
      const second = createProjectSessionManager(local, nodeBDir);
      await first.createSession({ sessionId, mode: 'execute', task: 'First', agentId: 'agent' });
      await first.createUserTurn(sessionId, 'First', 'shared');
      expect(await second.loadSession(sessionId)).toBeNull();
      expect(await second.getTurns(sessionId)).toEqual([]);
      expect((await second.listSessions()).sessions).toEqual([]);
      await second.createSession({ sessionId, mode: 'execute', task: 'Second', agentId: 'agent' });
      const next = await second.createUserTurn(sessionId, 'Second', 'shared');
      expect(next.sequence).toBe(1);
      expect(JSON.stringify(await first.getTurns(sessionId))).not.toContain('Second');

      const alias = join(nodeBDir, 'alias');
      symlinkSync(nodeADir, alias, 'dir');
      const reopened = createProjectSessionManager(local, alias);
      expect((await reopened.loadSession(sessionId))?.task).toBe('First');
      expect((await reopened.createUserTurn(sessionId, 'Continue', 'next')).sequence).toBe(2);
      expect(await second.getTurns(sessionId)).toEqual([next]);
    } finally { await cleanup(); }
  });

  // case: S-367.11
  it.each([undefined, '_platform', '_default'])('isolates local managed processes with project scope %s', async (projectId) => {
    const a = new ManagedProcessStore(nodeADir, { documentDatabase: db, projectId });
    const b = new ManagedProcessStore(nodeBDir, { documentDatabase: db, projectId });
    const same = { sessionId: 'same', processId: 'shared' };
    const first = await a.startProcess({ ...same, command: 'first' });
    expect(await b.listProcesses('same')).toEqual([]);
    expect(await b.markExited('shared')).toBeNull();
    const second = await b.startProcess({ ...same, command: 'second' });
    expect(await a.listProcesses('same')).toEqual([first]);
    expect(await b.listProcesses('same')).toEqual([second]);
  });

  // case: S-423.1
  it('declares owned document collections for sessions, turns, managed processes, and tool approvals', () => {
    const docPerm = manifest.permissions.platform?.database?.document;
    expect(docPerm?.owns).toEqual(
      expect.arrayContaining([
        'tool_approvals',
        'agent_sessions',
        'agent_turns',
        'agent_managed_processes',
      ]),
    );
    expect(docPerm?.ddl?.ownCollections).toBe(true);
  });

  // case: S-423.1
  it('persists confirmed sessions and turns to IDocumentDatabase and hydrates on a fresh node', async () => {
    const nodeA = new SessionManager(nodeADir, 'tenant-1', { documentDatabase: db, projectId: 'resumable' });
    const created = await nodeA.createSession({
      sessionId: 'sess-db-1',
      mode: 'execute',
      task: 'Resume me on another node',
      agentId: 'agent-1',
    });

    const userTurn = await nodeA.createUserTurn(created.id, 'Resume me on another node', 'run-1');
    const streamingTurn = makeTurn({
      id: 'turn-run-1-assistant',
      type: 'assistant',
      sequence: 2,
      status: 'streaming',
    });
    await nodeA.storeTurnSnapshot(created.id, streamingTurn);

    // Unconfirmed streaming turns must not be persisted to DB
    const midTurns = await db.find<StoredTurnDoc>('agent_turns', { sessionId: created.id });
    expect(midTurns).toHaveLength(1);

    const completedTurn = makeTurn({
      id: 'turn-run-1-assistant',
      type: 'assistant',
      sequence: 2,
      status: 'completed',
      metadata: { agentId: 'agent-1', runId: 'run-1' },
    });
    await nodeA.storeTurnSnapshot(created.id, completedTurn);
    await nodeA.updateSessionStatus(created.id, 'completed');

    // Fresh node has no local session files
    expect(existsSync(join(nodeBDir, '.kb', 'agents', 'sessions', created.id))).toBe(false);

    const nodeB = new SessionManager(nodeBDir, 'tenant-1', {projectId: 'resumable'});
    nodeB.setDocumentDatabase(db);

    const hydratedSession = await nodeB.loadSession(created.id);
    expect(hydratedSession).not.toBeNull();
    expect(hydratedSession?.id).toBe(created.id);
    expect(hydratedSession?.status).toBe('completed');
    expect(hydratedSession?.task).toBe('Resume me on another node');
    expect(hydratedSession?.createdAt).toBe(created.createdAt);

    const hydratedTurns = await nodeB.getTurns(created.id);
    expect(hydratedTurns.map((t) => t.id)).toEqual([userTurn.id, completedTurn.id]);
    expect(hydratedTurns[1]?.status).toBe('completed');

    // Local cache files are transparently hydrated on nodeB
    expect(existsSync(join(nodeBDir, '.kb', 'agents', 'sessions', created.id, 'session.json'))).toBe(true);
    expect(existsSync(join(nodeBDir, '.kb', 'agents', 'sessions', created.id, 'turns.json'))).toBe(true);

    // Tenant isolation prevents cross-tenant hydration
    const otherTenantDir = mkdtempSync(join(tmpdir(), 'kb-agents-other-tenant-'));
    try {
      const otherTenant = new SessionManager(otherTenantDir, 'tenant-2', { documentDatabase: db, projectId: 'resumable' });
      expect(await otherTenant.loadSession(created.id)).toBeNull();
      expect(await otherTenant.getTurns(created.id)).toEqual([]);
    } finally {
      rmSync(otherTenantDir, { recursive: true, force: true });
    }
  });

  // case: S-423.1
  it('preserves local-only SessionManager behavior without IDocumentDatabase', async () => {
    const localManager = new SessionManager(nodeADir);
    const session = await localManager.createSession({
      sessionId: 'sess-local-1',
      mode: 'execute',
      task: 'Local only task',
      agentId: 'agent-1',
    });
    const turn = await localManager.createUserTurn(session.id, 'Local only task', 'run-local');

    expect((await localManager.loadSession(session.id))?.id).toBe(session.id);
    expect((await localManager.getTurns(session.id)).map((t) => t.id)).toEqual([turn.id]);
  });

  // case: S-423.1
  it('tracks managed background processes and sleep-prevention leases across nodes via IDocumentDatabase', async () => {
    const storeA = new ManagedProcessStore(nodeADir, { documentDatabase: db, tenantId: 'tenant-1', projectId: 'resumable' });
    const t0 = Date.parse('2026-12-25T10:00:00.000Z');
    const started = await storeA.startProcess({
      processId: 'proc-dev-1',
      sessionId: 'sess-1',
      command: 'pnpm dev',
      startedAt: new Date(t0),
      leaseDurationMs: 60_000,
    });

    expect(started.status).toBe('running');
    expect(started.leaseExpiresAt).toBe('2026-12-25T10:01:00.000Z');

    // Fresh node observes running process and active lease from DB
    const storeB = new ManagedProcessStore(nodeBDir, { documentDatabase: db, tenantId: 'tenant-1', projectId: 'resumable' });
    expect(await storeB.hasActiveSleepLease(t0 + 30_000)).toBe(true);
    expect(await storeB.hasActiveSleepLease(t0 + 60_000)).toBe(false);

    const activeSummary = await storeB.getProcessSummary(undefined, t0 + 30_000);
    expect(activeSummary.total).toBe(1);
    expect(activeSummary.running).toBe(1);
    expect(activeSummary.expired).toBe(0);
    expect(activeSummary.hasActiveSleepLease).toBe(true);
    expect(activeSummary.nextLeaseExpiresAt).toBe('2026-12-25T10:01:00.000Z');
    expect(JSON.stringify(activeSummary).toLowerCase()).not.toContain('space');

    // Expired lease reports accurately without active sleep lease
    const expiredSummary = await storeB.getProcessSummary(undefined, t0 + 61_000);
    expect(expiredSummary.running).toBe(0);
    expect(expiredSummary.expired).toBe(1);
    expect(expiredSummary.hasActiveSleepLease).toBe(false);
    expect(expiredSummary.nextLeaseExpiresAt).toBeNull();

    // Mark exited and verify lease clears immediately
    const exited = await storeB.markExited('proc-dev-1', 0);
    expect(exited?.status).toBe('exited');
    expect(exited?.exitCode).toBe(0);
    expect(await storeA.hasActiveSleepLease(t0 + 10_000)).toBe(false);

    // Non-zero exit code marks process as failed
    await storeA.startProcess({
      processId: 'proc-fail-1',
      sessionId: 'sess-1',
      command: 'pnpm test',
      startedAt: new Date(t0),
      leaseDurationMs: 60_000,
    });
    const failed = await storeA.markExited('proc-fail-1', 1);
    expect(failed?.status).toBe('failed');
    expect(failed?.exitCode).toBe(1);

    const listed = await storeB.listProcesses('sess-1', t0 + 10_000);
    expect(listed.map((p) => p.processId).sort()).toEqual(['proc-dev-1', 'proc-fail-1']);
  });

  // case: S-423.1
  it('falls back to .kb/agents/managed-processes when IDocumentDatabase is absent', async () => {
    const store = new ManagedProcessStore(nodeADir);
    const t0 = Date.parse('2026-12-25T10:00:00.000Z');
    await store.startProcess({
      processId: 'proc-local-1',
      sessionId: 'sess-local',
      command: 'node server.js',
      startedAt: new Date(t0),
      leaseDurationMs: 120_000,
    });

    const dir = join(nodeADir, '.kb', 'agents', 'managed-processes');
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(dir)).toContain('proc-local-1.json');

    const raw = JSON.parse(readFileSync(join(dir, 'proc-local-1.json'), 'utf-8')) as { command: string };
    expect(raw.command).toBe('node server.js');

    const reloaded = new ManagedProcessStore(nodeADir);
    expect(await reloaded.hasActiveSleepLease(t0 + 10_000)).toBe(true);
    expect((await reloaded.listProcesses('sess-local', t0 + 10_000)).map((p) => p.processId)).toEqual(['proc-local-1']);
    await expect(
      reloaded.startProcess({ processId: '../escape', sessionId: 'sess-local', command: 'echo bad' }),
    ).rejects.toThrow();
  });

  // case: S-423.1
  it('isolates sessions, turns, and managed processes by projectId within the same tenantId and sessionId', async () => {
    const sharedSessionId = 'sess-shared-id';
    const projA = new SessionManager(nodeADir, 'tenant-shared', {
      documentDatabase: db,
      projectId: 'proj-alpha',
    });
    const projB = new SessionManager(nodeBDir, 'tenant-shared', {
      documentDatabase: db,
      projectId: 'proj-beta',
    });

    await projA.createSession({
      sessionId: sharedSessionId,
      mode: 'execute',
      task: 'Alpha secret task',
      agentId: 'agent-alpha',
    });
    await projA.createUserTurn(sharedSessionId, 'Alpha secret prompt', 'run-alpha-1');

    await projB.createSession({
      sessionId: sharedSessionId,
      mode: 'execute',
      task: 'Beta distinct task',
      agentId: 'agent-beta',
    });
    await projB.createUserTurn(sharedSessionId, 'Beta distinct prompt', 'run-beta-1');

    // Fresh nodes reading each project must see only their own session & turns
    const freshADir = mkdtempSync(join(tmpdir(), 'kb-agents-fresh-a-'));
    const freshBDir = mkdtempSync(join(tmpdir(), 'kb-agents-fresh-b-'));
    try {
      const freshA = new SessionManager(freshADir, 'tenant-shared', {
        documentDatabase: db,
        projectId: 'proj-alpha',
      });
      const freshB = new SessionManager(freshBDir, 'tenant-shared', {
        documentDatabase: db,
        projectId: 'proj-beta',
      });

      const sessA = await freshA.loadSession(sharedSessionId);
      const sessB = await freshB.loadSession(sharedSessionId);
      expect(sessA?.task).toBe('Alpha secret task');
      expect(sessB?.task).toBe('Beta distinct task');

      const turnsA = await freshA.getTurns(sharedSessionId);
      const turnsB = await freshB.getTurns(sharedSessionId);
      expect(turnsA.map((t) => t.id)).toEqual(['turn-run-alpha-1-user']);
      expect(turnsB.map((t) => t.id)).toEqual(['turn-run-beta-1-user']);

      // Unrelated project sharing same tenantId + sessionId sees nothing
      const otherProj = new SessionManager(freshADir, 'tenant-shared', {
        documentDatabase: db,
        projectId: 'proj-gamma',
      });
      expect(await otherProj.loadSession(sharedSessionId)).toBeNull();
      expect(await otherProj.getTurns(sharedSessionId)).toEqual([]);
    } finally {
      rmSync(freshADir, { recursive: true, force: true });
      rmSync(freshBDir, { recursive: true, force: true });
    }

    // Managed processes are also strictly project-scoped within the same tenant
    const t0 = Date.parse('2026-12-25T12:00:00.000Z');
    const procStoreA = new ManagedProcessStore(nodeADir, {
      documentDatabase: db,
      tenantId: 'tenant-shared',
      projectId: 'proj-alpha',
    });
    const procStoreB = new ManagedProcessStore(nodeBDir, {
      documentDatabase: db,
      tenantId: 'tenant-shared',
      projectId: 'proj-beta',
    });

    await procStoreA.startProcess({
      processId: 'proc-shared-1',
      sessionId: sharedSessionId,
      command: 'alpha dev server',
      startedAt: new Date(t0),
      leaseDurationMs: 60_000,
    });
    await procStoreB.startProcess({
      processId: 'proc-shared-1',
      sessionId: sharedSessionId,
      command: 'beta dev server',
      startedAt: new Date(t0),
      leaseDurationMs: 60_000,
    });

    expect((await procStoreA.listProcesses(sharedSessionId, t0 + 1000)).map((p) => p.command)).toEqual([
      'alpha dev server',
    ]);
    expect((await procStoreB.listProcesses(sharedSessionId, t0 + 1000)).map((p) => p.command)).toEqual([
      'beta dev server',
    ]);
  });

  // case: S-423.1
  it('reconciles stale local disk against newer confirmed IDocumentDatabase state', async () => {
    const sessionId = 'sess-reconcile-1';
    const nodeA = new SessionManager(nodeADir, 'tenant-r', {
      documentDatabase: db,
      projectId: 'proj-r',
    });
    await nodeA.createSession({
      sessionId,
      mode: 'execute',
      task: 'Initial task',
      agentId: 'agent-1',
    });
    const t1 = await nodeA.createUserTurn(sessionId, 'Initial prompt', 'run-r1');

    // Hydrate an older snapshot onto nodeB disk
    const nodeB = new SessionManager(nodeBDir, 'tenant-r', {
      documentDatabase: db,
      projectId: 'proj-r',
    });
    expect((await nodeB.loadSession(sessionId))?.status).toBe('active');
    expect((await nodeB.getTurns(sessionId)).map((t) => t.id)).toEqual([t1.id]);

    // Advance confirmed state on nodeA (newer updatedAt + extra confirmed turn)
    await new Promise((resolve) => setTimeout(resolve, 10));
    const t2 = makeTurn({
      id: 'turn-run-r1-assistant',
      type: 'assistant',
      sequence: 2,
      status: 'completed',
      metadata: { agentId: 'agent-1', runId: 'run-r1' },
    });
    await nodeA.storeTurnSnapshot(sessionId, t2);
    await nodeA.updateSessionStatus(sessionId, 'completed');

    // nodeB still has stale local disk, so loadSession and getTurns must hydrate newer DB state
    const reconciledSession = await nodeB.loadSession(sessionId);
    expect(reconciledSession?.status).toBe('completed');

    const reconciledTurns = await nodeB.getTurns(sessionId);
    expect(reconciledTurns.map((t) => t.id)).toEqual([t1.id, t2.id]);
    expect(reconciledTurns[1]?.status).toBe('completed');

    // Local disk cache on nodeB was refreshed
    const diskTurns = JSON.parse(
      readFileSync(join(nodeBDir, '.kb', 'agents', 'sessions', sessionId, 'turns.json'), 'utf-8'),
    ) as Turn[];
    expect(diskTurns.map((t) => t.id)).toEqual([t1.id, t2.id]);
  });

  // case: S-423.1
  it('wires documentDatabase, tenantId, and projectId via createProjectSessionManager', async () => {
    const { ctx, cleanup } = createTestContext({
      cwd: nodeADir,
      host: 'rest',
      tenantId: 'tenant-ctx',
      projectId: 'proj-ctx',
      platform: { documentDatabase: db },
    });
    try {
      const writer = createProjectSessionManager(ctx as PluginContextV3);
      await writer.createSession({
        sessionId: 'sess-ctx-1',
        mode: 'execute',
        task: 'Context wired session',
        agentId: 'agent-1',
      });

      const reader = createProjectSessionManager(ctx as PluginContextV3, nodeBDir);
      const loaded = await reader.loadSession('sess-ctx-1');
      expect(loaded?.task).toBe('Context wired session');
      expect(loaded?.projectId).toBe('proj-ctx');
      expect(loaded?.tenantId).toBe('tenant-ctx');
    } finally {
      cleanup();
    }
  });

  // case: S-423.1
  it('discovers DB-persisted sessions via listSessions() on a fresh node and populates summary from turns', async () => {
    const nodeA = new SessionManager(nodeADir, 'tenant-list', {
      documentDatabase: db,
      projectId: 'proj-list',
    });
    await nodeA.createSession({
      sessionId: 'sess-db-list-1',
      mode: 'execute',
      task: 'Discover me on a fresh node',
      agentId: 'agent-1',
    });
    await nodeA.createUserTurn('sess-db-list-1', 'Discover me on a fresh node', 'run-list-1');
    const startedAt = new Date(Date.now() + 30_000).toISOString();
    const completedAt = new Date(Date.now() + 60_000).toISOString();
    await nodeA.storeTurnSnapshot(
      'sess-db-list-1',
      makeTurn({
        id: 'turn-run-list-1-assistant',
        type: 'assistant',
        sequence: 2,
        status: 'completed',
        startedAt,
        completedAt,
        steps: [
          {
            type: 'text',
            id: 'step-assistant-1',
            timestamp: completedAt,
            content: 'Finished discovering session from DB',
            role: 'assistant',
          },
        ],
        metadata: { agentId: 'agent-1', runId: 'run-list-1' },
      }),
    );

    // Other project session must NOT leak into proj-list
    const otherProj = new SessionManager(nodeADir, 'tenant-list', {
      documentDatabase: db,
      projectId: 'proj-other',
    });
    await otherProj.createSession({
      sessionId: 'sess-other-proj',
      mode: 'execute',
      task: 'Should stay hidden',
      agentId: 'agent-1',
    });

    const freshNodeDir = mkdtempSync(join(tmpdir(), 'kb-agents-fresh-list-'));
    try {
      expect(existsSync(join(freshNodeDir, '.kb', 'agents', 'sessions'))).toBe(false);
      const freshNode = new SessionManager(freshNodeDir, 'tenant-list', {
        documentDatabase: db,
        projectId: 'proj-list',
      });

      const { sessions, total } = await freshNode.listSessions();
      expect(total).toBe(1);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.id).toBe('sess-db-list-1');
      expect(sessions[0]?.runCount).toBe(1);
      expect(sessions[0]?.lastMessage).toBe('Finished discovering session from DB');
      expect(sessions[0]?.lastActivityAt).toBe(completedAt);
    } finally {
      rmSync(freshNodeDir, { recursive: true, force: true });
    }
  });

  // case: S-423.1
  it('attaches managedProcesses summary in get-session-handler when processes exist', async () => {
    const { ctx, cleanup } = createTestContext({
      cwd: nodeADir,
      host: 'rest',
      tenantId: 'tenant-proc',
      projectId: 'proj-proc',
      platform: { documentDatabase: db },
    });
    try {
      const sessionManager = createProjectSessionManager(ctx as PluginContextV3);
      await sessionManager.createSession({
        sessionId: 'sess-with-proc',
        mode: 'execute',
        task: 'Session with background process',
        agentId: 'agent-1',
      });
      await sessionManager.createSession({
        sessionId: 'sess-no-proc',
        mode: 'execute',
        task: 'Session without background process',
        agentId: 'agent-1',
      });

      const procStore = createProjectManagedProcessStore(ctx as PluginContextV3);
      await procStore.startProcess({
        processId: 'proc-bg-1',
        sessionId: 'sess-with-proc',
        command: 'pnpm dev',
        leaseDurationMs: 5 * 60_000,
      });

      const withProc = await getSessionHandler.execute(ctx as PluginContextV3, {
        params: { sessionId: 'sess-with-proc' },
      });
      expect(withProc.session.id).toBe('sess-with-proc');
      expect(withProc.managedProcesses?.total).toBe(1);
      expect(withProc.managedProcesses?.running).toBe(1);
      expect(withProc.managedProcesses?.hasActiveSleepLease).toBe(true);

      const withoutProc = await getSessionHandler.execute(ctx as PluginContextV3, {
        params: { sessionId: 'sess-no-proc' },
      });
      expect(withoutProc.session.id).toBe('sess-no-proc');
      expect(withoutProc.managedProcesses).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  // case: S-423.1
  it('tracks execution lease start/release via trackManagedProcessExecution and shell_exec tool', async () => {
    const store = new ManagedProcessStore(nodeADir, { documentDatabase: db, tenantId: 'tenant-lease' });
    let leaseDuringRun = false;
    const output = await trackManagedProcessExecution(
      store,
      { sessionId: 'sess-exec', command: 'echo ok', leaseDurationMs: 60_000 },
      async () => {
        leaseDuringRun = await store.hasActiveSleepLease();
        return { exitCode: 0, value: 'ok' };
      },
    );
    expect(output).toBe('ok');
    expect(leaseDuringRun).toBe(true);
    expect(await store.hasActiveSleepLease()).toBe(false);
    const completed = await store.listProcesses('sess-exec');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.status).toBe('exited');
    expect(completed[0]?.exitCode).toBe(0);

    await expect(
      trackManagedProcessExecution(
        store,
        { sessionId: 'sess-exec', command: 'false', leaseDurationMs: 60_000 },
        async () => {
          throw Object.assign(new Error('boom'), { exitCode: 2 });
        },
      ),
    ).rejects.toThrow('boom');
    const afterFailure = await store.listProcesses('sess-exec');
    expect(afterFailure.some((p) => p.command === 'false' && p.status === 'failed' && p.exitCode === 2)).toBe(true);
    expect(await store.hasActiveSleepLease()).toBe(false);

    const shellTool = createShellExecTool({ workingDir: nodeADir, sessionId: 'sess-shell' });
    const okRes = await shellTool.executor({ command: 'echo shell-ok' });
    expect(okRes.success).toBe(true);
    const failRes = await shellTool.executor({ command: 'node -e "process.exit(3)"' });
    expect(failRes.success).toBe(false);

    const shellStore = new ManagedProcessStore(nodeADir);
    const shellRecords = await shellStore.listProcesses('sess-shell');
    expect(shellRecords).toHaveLength(2);
    expect(shellRecords.find((r) => r.command === 'echo shell-ok')?.status).toBe('exited');
    expect(shellRecords.find((r) => r.command === 'echo shell-ok')?.exitCode).toBe(0);
    expect(shellRecords.find((r) => r.command.includes('process.exit(3)'))?.status).toBe('failed');
    expect(shellRecords.find((r) => r.command.includes('process.exit(3)'))?.exitCode).toBe(3);
    expect(await shellStore.hasActiveSleepLease()).toBe(false);
  });

  // case: S-423.1
  it('writes shell_exec managed process records to the same project/tenant-scoped DB store read by createProjectManagedProcessStore', async () => {
    const { ctx, cleanup } = createTestContext({
      cwd: nodeADir,
      host: 'rest',
      tenantId: 'tenant-scoped',
      projectId: 'proj-scoped',
      platform: { documentDatabase: db },
    });
    const { ctx: otherProjCtx, cleanup: otherCleanup } = createTestContext({
      cwd: nodeBDir,
      host: 'rest',
      tenantId: 'tenant-scoped',
      projectId: 'proj-other',
      platform: { documentDatabase: db },
    });
    try {
      const shellTool = createShellExecTool({
        workingDir: nodeADir,
        sessionId: 'sess-scoped-shell',
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        documentDatabase: ctx.platform.documentDatabase,
      });

      const res = await shellTool.executor({ command: 'echo scoped-ok' });
      expect(res.success).toBe(true);

      // Fresh node reading the same tenant + project sees the record written by shell_exec
      const reader = createProjectManagedProcessStore(ctx as PluginContextV3, nodeBDir);
      const records = await reader.listProcesses('sess-scoped-shell');
      expect(records).toHaveLength(1);
      expect(records[0]?.command).toBe('echo scoped-ok');
      expect(records[0]?.status).toBe('exited');
      expect(records[0]?.exitCode).toBe(0);

      // Different project in same tenant does NOT see it
      const otherReader = createProjectManagedProcessStore(otherProjCtx as PluginContextV3, nodeBDir);
      expect(await otherReader.listProcesses('sess-scoped-shell')).toEqual([]);
    } finally {
      cleanup();
      otherCleanup();
    }
  });
});
