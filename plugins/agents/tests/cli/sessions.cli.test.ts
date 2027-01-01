import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../src/core/planning/session-manager.js';
import { SessionControls } from '../../src/rest/session-controls.js';
import {
  sessionsArchiveCommand,
  sessionsDeleteCommand,
  sessionsListCommand,
  sessionsRestoreCommand,
  sessionsShowCommand,
} from '../../src/cli/commands/sessions.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-sessions-cli-'));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(cwd: string, db: InMemoryDocumentDatabase, overrides: Record<string, unknown> = {}) {
  const { ui, captured } = createCapturedUI();
  const base = createMockContext({ ui, cwd });
  return {
    ctx: {
      ...base,
      cwd,
      tenantId: 't1',
      projectId: 'p1',
      hostContext: { securedMode: false },
      platform: { ...base.platform, documentDatabase: db },
      ...overrides,
    } as unknown as PluginCommandContextV3,
    captured,
  };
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

describe('agent:sessions CLI commands', () => {
  it('lists sessions with origin, status, archived, and limit filters', async () => {
    const { ctx, captured } = makeCtx(root, db);
    const manager = createProjectSessionManager(ctx);
    const s1 = await manager.createSession({ mode: 'execute', task: 'first task', agentId: 'orchestrator' });
    const s2 = await manager.createSession({ mode: 'execute', task: 'second task', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(root, s1.id, { ownerUserId: 'local-admin', origin: { kind: 'studio' } });
    await SessionControls.saveProvenance(root, s2.id, { ownerUserId: 'local-admin', origin: { kind: 'workflow' } });
    await SessionControls.organize(root, s2.id, { archived: true });
    await SessionControls.organize(root, s1.id, { pinned: true });

    const all = await sessionsListCommand.execute(ctx, {}) as { sessions: Array<{ id: string }>; total: number };
    expect(all.total).toBe(2);
    expect(all.sessions[0]?.id).toBe(s1.id);
    expect(captured.writes.join('')).toContain(s1.id);

    const onlyWorkflow = await sessionsListCommand.execute(ctx, { origin: 'workflow', json: true }) as {
      sessions: Array<{ id: string }>;
      total: number;
    };
    expect(onlyWorkflow.total).toBe(1);
    expect(onlyWorkflow.sessions[0]?.id).toBe(s2.id);

    const activeOnly = await sessionsListCommand.execute(ctx, { archived: false, json: true }) as {
      sessions: Array<{ id: string }>;
      total: number;
    };
    expect(activeOnly.total).toBe(1);
    expect(activeOnly.sessions[0]?.id).toBe(s1.id);

    const limited = await sessionsListCommand.execute(ctx, { limit: 1, json: true }) as {
      sessions: Array<{ id: string }>;
      total: number;
    };
    expect(limited.sessions).toHaveLength(1);
    expect(limited.total).toBe(2);
  });

  it('shows a session and reports missing IDs cleanly', async () => {
    const { ctx, captured } = makeCtx(root, db);
    const manager = createProjectSessionManager(ctx);
    const created = await manager.createSession({ mode: 'execute', task: 'show me', agentId: 'orchestrator' });

    expect(await sessionsShowCommand.execute(ctx, {})).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
    expect(await sessionsShowCommand.execute(ctx, { 'session-id': 'nonexistent-session' })).toMatchObject({
      ok: false,
      error: { code: 'KB_SESSION_NOT_FOUND' },
    });

    const shown = await sessionsShowCommand.execute(ctx, { 'session-id': created.id }) as { session: { id: string } };
    expect(shown.session.id).toBe(created.id);
    expect(captured.writes.join('')).toContain(created.id);
  });

  it('archives and restores sessions and validates missing session-id', async () => {
    const { ctx } = makeCtx(root, db);
    const manager = createProjectSessionManager(ctx);
    const created = await manager.createSession({ mode: 'execute', task: 'archive me', agentId: 'orchestrator' });

    expect(await sessionsArchiveCommand.execute(ctx, {})).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
    expect(await sessionsRestoreCommand.execute(ctx, {})).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });

    expect(await sessionsArchiveCommand.execute(ctx, { sessionId: created.id })).toEqual({
      archived: true,
      sessionId: created.id,
    });
    expect((await SessionControls.read(root, created.id)).archived).toBe(true);

    expect(await sessionsRestoreCommand.execute(ctx, { 'session-id': created.id })).toEqual({
      restored: true,
      sessionId: created.id,
    });
    expect((await SessionControls.read(root, created.id)).archived).toBe(false);
  });

  it('requires --yes for delete, deletes when confirmed, and converts PluginError to envelope', async () => {
    const { ctx } = makeCtx(root, db);
    const manager = createProjectSessionManager(ctx);
    const created = await manager.createSession({ mode: 'execute', task: 'delete me', agentId: 'orchestrator' });

    expect(await sessionsDeleteCommand.execute(ctx, {})).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
    expect(await sessionsDeleteCommand.execute(ctx, { 'session-id': created.id })).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Confirmation required to delete a session.' },
    });

    expect(await sessionsDeleteCommand.execute(ctx, { 'session-id': created.id, yes: true })).toEqual({
      deleted: true,
      sessionId: created.id,
    });
    expect(await manager.getSessionInfo(created.id)).toBeNull();

    const missing = await sessionsDeleteCommand.execute(ctx, { 'session-id': created.id, yes: true });
    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' },
    });
  });
});
