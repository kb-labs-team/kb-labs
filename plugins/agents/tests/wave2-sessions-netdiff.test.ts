// Wave 2 unit tests: net-diff aggregation, reverted/binary/conflict detection, and actionable attention count.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { computeSessionNetDiff } from '../src/rest/handlers/session-net-diff-handler.js';
import { SessionControls } from '../src/rest/session-controls.js';
import { SessionManager } from '../src/core/planning/session-manager.js';
import { ThreadAccessProfileStore } from '../src/core/tools/access-profile.js';
import { deleteAgentSession } from '../src/rest/handlers/delete-session-handler.js';
import { sessionsDeleteCommand } from '../src/cli/commands/sessions.js';
import { attentionCountHandler } from '../src/rest/handlers/session-organization-handler.js';
import { RunManager } from '../src/rest/run-manager.js';
import type { FileChange } from '../src/history/types.js';

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-wave2-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function change(partial: Partial<FileChange> & Pick<FileChange, 'id' | 'filePath' | 'operation' | 'timestamp'>): FileChange {
  return {
    sessionId: 's1',
    runId: 'r1',
    agentId: 'orchestrator',
    after: { content: '', hash: 'h' },
    ...partial,
  };
}

describe('computeSessionNetDiff', () => {
  // case: S-477.1
  it('excludes files edited multiple times and reverted back to baseline', () => {
    const changes: FileChange[] = [
      change({ id: 'c1', filePath: 'a.ts', operation: 'update', timestamp: 1, before: { content: 'orig\n', hash: '1' }, after: { content: 'v1\n', hash: '2' } }),
      change({ id: 'c2', filePath: 'a.ts', operation: 'update', timestamp: 2, before: { content: 'v1\n', hash: '2' }, after: { content: 'v2\n', hash: '3' } }),
      change({ id: 'c3', filePath: 'a.ts', operation: 'update', timestamp: 3, before: { content: 'v2\n', hash: '3' }, after: { content: 'orig\n', hash: '1' } }),
      change({ id: 'c4', filePath: 'b.ts', operation: 'update', timestamp: 4, before: { content: 'hello\n', hash: '4' }, after: { content: 'hello world\n', hash: '5' } }),
    ];
    const disk = new Map([
      ['a.ts', { exists: true, content: 'orig\n' }],
      ['b.ts', { exists: true, content: 'hello world\n' }],
    ]);
    const res = computeSessionNetDiff(changes, disk);
    expect(res.files.map((f) => f.filePath)).toEqual(['b.ts']);
    expect(res.revertedFiles.map((f) => f.filePath)).toEqual(['a.ts']);
    expect(res.diffStats.files).toBe(1);
    expect(res.diffStats.added).toBeGreaterThan(0);
  });

  // case: S-477.2
  it('flags deleted+recreated, binary, and external edit conflicts accurately', () => {
    const changes: FileChange[] = [
      change({ id: 'd1', filePath: 're.ts', operation: 'delete', timestamp: 1, before: { content: 'old\n', hash: '1' }, after: { content: '', hash: '0' } }),
      change({ id: 'd2', filePath: 're.ts', operation: 'create', timestamp: 2, after: { content: 'new\n', hash: '2' } }),
      change({ id: 'bin1', filePath: 'img.png', operation: 'update', timestamp: 3, before: { content: 'a\0b', hash: '3' }, after: { content: 'a\0c', hash: '4' } }),
      change({ id: 'cf1', filePath: 'manual.ts', operation: 'update', timestamp: 4, before: { content: 'base\n', hash: '5' }, after: { content: 'agent\n', hash: '6' } }),
    ];
    const disk = new Map([
      ['re.ts', { exists: true, content: 'new\n' }],
      ['img.png', { exists: true, isBinary: true }],
      ['manual.ts', { exists: true, content: 'human edited\n' }],
    ]);
    const res = computeSessionNetDiff(changes, disk);
    expect(res.files.find((f) => f.filePath === 're.ts')?.deletedAndRecreated).toBe(true);
    expect(res.files.find((f) => f.filePath === 'img.png')?.binary).toBe(true);
    expect(res.files.find((f) => f.filePath === 'manual.ts')?.conflict).toBe(true);
  });
});

describe('SessionControls provenance immutability', () => {
  // case: S-476.1
  it('persists server-derived origin and ownerUserId and refuses silent overwrite', async () => {
    const root = makeTmp();
    await SessionControls.saveProvenance(root, 'sess-1', {
      ownerUserId: 'user-a',
      origin: { kind: 'studio' },
    });
    await SessionControls.saveProvenance(root, 'sess-1', {
      ownerUserId: 'attacker',
      origin: { kind: 'workflow' },
    });
    const state = await SessionControls.read(root, 'sess-1');
    expect(state.ownerUserId).toBe('user-a');
    expect(state.origin?.kind).toBe('studio');
  });
});

function makeSecuredCtx(cwd: string, db: InMemoryDocumentDatabase, opts: {
  userId: string;
  permissions: string[];
}): PluginContextV3 {
  const permSet = new Set(opts.permissions);
  return {
    host: 'cli',
    cwd,
    tenantId: 't1',
    projectId: 'p1',
    hostContext: { securedMode: true, canApprove: true, authContext: { source: 'browser-session' } },
    caller: {
      authenticated: true,
      userId: opts.userId,
      hasPermission: (p: string) => permSet.has(p),
      requirePermission: (p: string) => {
        if (!permSet.has(p)) { throw new Error(`Missing ${p}`); }
      },
    },
    platform: {
      logger: new NoOpLogger(),
      documentDatabase: db,
    },
    ui: { write: () => {} },
  } as unknown as PluginContextV3;
}

describe('authoritative permanent deletion and attention counts', () => {
  it('deletes session and turns from DB and file store so deleted sessions do not resurrect', async () => {
    const root = makeTmp();
    const db = new InMemoryDocumentDatabase();
    const manager = new SessionManager(root, 't1', { documentDatabase: db, projectId: 'p1' });
    const session = await manager.createSession({ mode: 'execute', task: 'temp', agentId: 'orchestrator' });
    await manager.createUserTurn(session.id, 'temp', 'run-1');

    const profileStore = new ThreadAccessProfileStore(root, { docs: db });
    await profileStore.set({ tenantId: 't1', projectId: 'p1', sessionId: session.id, profileId: 'dev', createdByUserId: 'alice' });
    expect(await profileStore.get('t1', 'p1', session.id)).not.toBeNull();

    await profileStore.delete('t1', 'p1', session.id);
    expect(await profileStore.get('t1', 'p1', session.id)).toBeNull();

    await manager.deleteSession(session.id);
    expect(await manager.loadSession(session.id)).toBeNull();
    const listed = await manager.listSessions({});
    expect(listed.sessions.some((s) => s.id === session.id)).toBe(false);
  });

  it('enforces REST/CLI secured-mode delete parity including ownership, capability, and automation audit guard', async () => {
    const root = makeTmp();
    const db = new InMemoryDocumentDatabase();
    const manager = new SessionManager(root, 't1', { documentDatabase: db, projectId: 'p1' });

    const owned = await manager.createSession({ mode: 'execute', task: 'owned', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(root, owned.id, { ownerUserId: 'alice', origin: { kind: 'studio' } });

    const otherCtx = makeSecuredCtx(root, db, { userId: 'bob', permissions: ['plugin:@kb-labs/agents:sessions-delete'] });
    await expect(deleteAgentSession(otherCtx, owned.id)).rejects.toThrow(/own sessions/i);
    const cliOther = await (sessionsDeleteCommand as unknown as { execute: (c: unknown, i: unknown) => Promise<unknown> }).execute(otherCtx, { 'session-id': owned.id, yes: true });
    expect(cliOther).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });

    const ownerNoCapCtx = makeSecuredCtx(root, db, { userId: 'alice', permissions: [] });
    await expect(deleteAgentSession(ownerNoCapCtx, owned.id)).rejects.toThrow(/sessions-delete/i);

    const ownerCapCtx = makeSecuredCtx(root, db, { userId: 'alice', permissions: ['plugin:@kb-labs/agents:sessions-delete'] });
    expect(await deleteAgentSession(ownerCapCtx, owned.id)).toEqual({ deleted: true, sessionId: owned.id });
    expect(await manager.loadSession(owned.id)).toBeNull();

    const auto = await manager.createSession({ mode: 'execute', task: 'auto', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(root, auto.id, { ownerUserId: 'system', origin: { kind: 'workflow' } });
    await expect(deleteAgentSession(ownerCapCtx, auto.id)).rejects.toThrow(/audit history/i);

    const adminCtx = makeSecuredCtx(root, db, { userId: 'admin', permissions: ['plugins:write'] });
    expect(await (sessionsDeleteCommand as unknown as { execute: (c: unknown, i: unknown) => Promise<unknown> }).execute(adminCtx, { 'session-id': auto.id, yes: true }))
      .toEqual({ deleted: true, sessionId: auto.id });
  });

  it('excludes live running sessions from attentionCountHandler interrupted tally', async () => {
    const root = makeTmp();
    const db = new InMemoryDocumentDatabase();
    const manager = new SessionManager(root, 't1', { documentDatabase: db, projectId: 'p1' });
    const runId = RunManager.generateRunId();
    await RunManager.register(runId, 'live-task', undefined, manager, 's-live', root);
    await RunManager.updateStatus(runId, 'running');
    try {
      await SessionControls.saveProvenance(root, 's-live', { ownerUserId: 'alice', origin: { kind: 'studio' } });
      await SessionControls.startRun(root, 's-live', runId);

      await SessionControls.saveProvenance(root, 's-stale', { ownerUserId: 'alice', origin: { kind: 'studio' } });
      await SessionControls.startRun(root, 's-stale', 'missing-stale-run');

      const ctx = makeSecuredCtx(root, db, { userId: 'alice', permissions: [] });
      const res = await attentionCountHandler.execute(ctx, {} as never);
      expect(res.interrupted).toBe(1);
      expect(res.count).toBe(1);
    } finally {
      await RunManager.updateStatus(runId, 'completed');
    }
  });
});
