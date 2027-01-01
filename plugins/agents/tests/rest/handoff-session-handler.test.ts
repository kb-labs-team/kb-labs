import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase, mockLogger } from '@kb-labs/sdk/testing';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../src/core/planning/session-manager.js';
import { SessionControls } from '../../src/rest/session-controls.js';
import { handoffSessionHandler } from '../../src/rest/handlers/handoff-session-handler.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-handoff-'));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(cwd: string, db: InMemoryDocumentDatabase, opts: {
  secured?: boolean;
  source?: string;
  userId?: string;
  permissions?: string[];
} = {}): PluginContextV3 {
  const permSet = new Set(opts.permissions ?? []);
  return {
    host: 'rest',
    cwd,
    tenantId: 't1',
    projectId: 'p1',
    hostContext: {
      securedMode: opts.secured ?? true,
      canApprove: true,
      authContext: { source: opts.source ?? 'browser-session' },
    },
    caller: {
      authenticated: true,
      userId: opts.userId ?? 'human-1',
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

describe('handoffSessionHandler', () => {
  it('rejects delegated tokens and callers lacking run capability', async () => {
    const delegated = makeCtx(root, db, { source: 'api-token', permissions: ['plugin:@kb-labs/agents:run'] });
    await expect(
      handoffSessionHandler.execute(delegated, { params: { sessionId: 's1' } } as RestInput),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

    const noCap = makeCtx(root, db, { permissions: [] });
    await expect(
      handoffSessionHandler.execute(noCap, { params: { sessionId: 's1' } } as RestInput),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
  });

  it('returns not found when parent session does not exist', async () => {
    const ctx = makeCtx(root, db, { permissions: ['plugin:@kb-labs/agents:run'] });
    await expect(
      handoffSessionHandler.execute(ctx, { params: { sessionId: 'missing-parent' } } as RestInput),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' });
  });

  it('creates a linked studio child session while keeping parent provenance immutable', async () => {
    const ctx = makeCtx(root, db, { userId: 'human-42', permissions: ['plugin:@kb-labs/agents:run'] });
    const manager = createProjectSessionManager(ctx);
    const parent = await manager.createSession({
      mode: 'execute',
      task: 'nightly audit',
      agentId: 'orchestrator',
      name: 'Nightly Audit',
    });
    await SessionControls.saveProvenance(root, parent.id, {
      ownerUserId: 'bot-1',
      origin: { kind: 'workflow', refId: 'wf-9' },
    });

    const res = await handoffSessionHandler.execute(ctx, {
      params: { sessionId: parent.id },
      body: { task: 'Fix the failing test' },
    } as RestInput) as {
      session: { id: string; parentSessionId?: string; ownerUserId?: string; origin?: { kind: string; refId?: string } };
      parentSessionId: string;
    };

    expect(res.parentSessionId).toBe(parent.id);
    expect(res.session.id).not.toBe(parent.id);
    expect(res.session.parentSessionId).toBe(parent.id);
    expect(res.session.ownerUserId).toBe('human-42');
    expect(res.session.origin?.kind).toBe('studio');
    expect(res.session.origin?.refId).toBe(parent.id);

    const parentState = await SessionControls.read(root, parent.id);
    expect(parentState.ownerUserId).toBe('bot-1');
    expect(parentState.origin?.kind).toBe('workflow');
    expect(parentState.childSessionIds).toContain(res.session.id);

    const defaultTaskRes = await handoffSessionHandler.execute(ctx, {
      params: { sessionId: parent.id },
      body: {},
    } as RestInput) as { session: { task?: string } };
    expect(defaultTaskRes.session.task).toContain('Follow-up from workflow');
  });
});
