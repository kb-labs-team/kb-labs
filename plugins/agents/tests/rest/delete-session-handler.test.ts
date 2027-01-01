import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase, mockLogger } from '@kb-labs/sdk/testing';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../src/core/planning/session-manager.js';
import { ThreadAccessProfileStore } from '../../src/core/tools/access-profile.js';
import { SessionControls } from '../../src/rest/session-controls.js';
import { RunManager } from '../../src/rest/run-manager.js';
import { deleteAgentSession, deleteSessionHandler } from '../../src/rest/handlers/delete-session-handler.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-del-sess-'));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(cwd: string, db: InMemoryDocumentDatabase, opts: {
  secured?: boolean;
  userId?: string;
  permissions?: string[];
} = {}): PluginContextV3 {
  const permSet = new Set(opts.permissions ?? []);
  return {
    host: 'rest',
    cwd,
    tenantId: 't1',
    projectId: 'p1',
    hostContext: { securedMode: opts.secured ?? true, canApprove: true },
    caller: {
      authenticated: true,
      userId: opts.userId ?? 'u1',
      hasPermission: (p: string) => permSet.has(p),
      requirePermission: (p: string) => {
        if (!permSet.has(p)) {
          throw new Error(`Missing ${p}`);
        }
      },
    },
    platform: {
      logger: mockLogger(),
      documentDatabase: db,
    },
  } as unknown as PluginContextV3;
}

let root: string;
let db: InMemoryDocumentDatabase;

beforeEach(() => {
  root = makeTempDir();
  db = new InMemoryDocumentDatabase();
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('deleteAgentSession / deleteSessionHandler', () => {
  it('returns not found when session does not exist', async () => {
    const ctx = makeCtx(root, db, { secured: false });
    await expect(deleteAgentSession(ctx, 'missing-session')).rejects.toMatchObject({
      code: 'KB_RUNTIME_RESOURCE_NOT_FOUND',
    });
  });

  it('blocks deleting automation sessions without plugins:write admin permission', async () => {
    const nonAdmin = makeCtx(root, db, {
      userId: 'u1',
      permissions: ['plugin:@kb-labs/agents:sessions-delete'],
    });
    const manager = createProjectSessionManager(nonAdmin);
    const s = await manager.createSession({ mode: 'execute', task: 'auto', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(root, s.id, { ownerUserId: 'u1', origin: { kind: 'workflow' } });

    await expect(deleteAgentSession(nonAdmin, s.id)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

    const admin = makeCtx(root, db, { userId: 'u2', permissions: ['plugins:write'] });
    expect(await deleteSessionHandler.execute(admin, { params: { sessionId: s.id } } as RestInput)).toEqual({
      deleted: true,
      sessionId: s.id,
    });
    expect(await manager.getSessionInfo(s.id)).toBeNull();
  });

  it('enforces ownership and sessions-delete capability for manual sessions', async () => {
    const other = makeCtx(root, db, {
      userId: 'other-user',
      permissions: ['plugin:@kb-labs/agents:sessions-delete'],
    });
    const manager = createProjectSessionManager(other);
    const s = await manager.createSession({ mode: 'execute', task: 'manual', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(root, s.id, { ownerUserId: 'owner-1', origin: { kind: 'studio' } });

    await expect(deleteAgentSession(other, s.id)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

    const ownerNoCap = makeCtx(root, db, { userId: 'owner-1', permissions: [] });
    await expect(deleteAgentSession(ownerNoCap, s.id)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

    const profileStore = new ThreadAccessProfileStore(root, { docs: db });
    await profileStore.set('t1', 'p1', s.id, 'read-only', 'owner-1');

    const ownerWithCap = makeCtx(root, db, {
      userId: 'owner-1',
      permissions: ['plugin:@kb-labs/agents:sessions-delete'],
    });
    expect(await deleteAgentSession(ownerWithCap, s.id)).toEqual({ deleted: true, sessionId: s.id });
    expect(await manager.getSessionInfo(s.id)).toBeNull();
    expect(await profileStore.get('t1', 'p1', s.id)).toBeNull();
  });

  it('returns 409 conflict when session is reserved or has an active run', async () => {
    const ctx = makeCtx(root, db, { secured: false, userId: 'u1' });
    const manager = createProjectSessionManager(ctx);
    const s = await manager.createSession({ mode: 'execute', task: 'busy', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(root, s.id, { ownerUserId: 'u1', origin: { kind: 'studio' } });

    expect(RunManager.reserveSession(root, s.id)).toBe(true);
    try {
      await expect(deleteAgentSession(ctx, s.id)).rejects.toMatchObject({ code: 'KB_RUNTIME_CONFLICT' });
    } finally {
      RunManager.releaseSession(root, s.id);
    }

    await SessionControls.startRun(root, s.id, 'run-active-1');
    await expect(deleteAgentSession(ctx, s.id)).rejects.toMatchObject({ code: 'KB_RUNTIME_CONFLICT' });
  });
});
