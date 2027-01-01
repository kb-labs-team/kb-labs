import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addToolApproval,
  listToolApprovals,
  removeToolApproval,
} from '../tool-approvals-handler.js';
import {
  deleteSessionApprovalsHandler,
  listSessionApprovalsHandler,
} from '../session-approvals-handler.js';
import { projectToolApprovals } from '../../../core/tools/project-tool-approvals.js';
import { sessionToolApprovals } from '../../../core/tools/session-tool-approvals.js';

const temps: string[] = [];
const originalSecret = process.env.GATEWAY_INTERNAL_SECRET;

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'approvals-handler-'));
  temps.push(dir);
  return dir;
}

function makeCtx(
  cwd: string,
  db: InMemoryDocumentDatabase,
  options: {
    userId: string;
    tenantId?: string;
    projectId?: string;
    secured?: boolean;
    canApprove?: boolean;
    permissions?: string[];
    authSource?: string;
    authType?: string;
  },
): PluginContextV3 {
  const perms = new Set(options.permissions ?? []);
  return {
    cwd,
    host: 'rest',
    tenantId: options.tenantId ?? 'tenant-a',
    projectId: options.projectId ?? 'proj-1',
    platform: { documentDatabase: db },
    caller: {
      authenticated: true,
      userId: options.userId,
      permissions: [...perms],
      hasPermission: (p: string) => perms.has('*') || perms.has(p),
      requirePermission: (p: string) => {
        if (!perms.has('*') && !perms.has(p)) {
          throw new Error(`Missing permission ${p}`);
        }
      },
    },
    hostContext: {
      host: 'rest',
      tenantId: options.tenantId ?? 'tenant-a',
      securedMode: options.secured ?? true,
      canApprove: options.canApprove ?? true,
      authContext: { source: options.authSource ?? 'browser-session' },
      headers: {
        'x-kb-auth-source': options.authSource ?? 'browser-session',
        'x-kb-auth-type': options.authType ?? 'user',
      },
    },
  } as unknown as PluginContextV3;
}

afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
  if (originalSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; }
  else { process.env.GATEWAY_INTERNAL_SECRET = originalSecret; }
});

describe('tool-approvals and session-approvals handlers (RBAC & multi-user isolation)', () => {
  // case: S-369.23
  it('isolates saved project commands strictly per user and ignores legacy ownerless v1 records', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';
    const cwd = makeRepo();
    const db = new InMemoryDocumentDatabase();

    // Seed legacy ownerless record (no userId, v1 scope format)
    await db.ensureCollection('tool_approvals', { indexes: [{ path: 'scope' }] });
    await db.insertOne('tool_approvals', {
      scope: 'legacy-ownerless-scope',
      command: 'pwd',
      cwd: '.',
    });

    const alice = makeCtx(cwd, db, {
      userId: 'user-alice',
      permissions: ['plugin:@kb-labs/agents:run', 'plugin:@kb-labs/agents:shell-exec'],
    });
    const bob = makeCtx(cwd, db, {
      userId: 'user-bob',
      permissions: ['plugin:@kb-labs/agents:run', 'plugin:@kb-labs/agents:shell-exec'],
    });

    const created = await addToolApproval.execute(alice, {
      body: { command: 'git diff --stat', cwd: '.' },
    } as never);
    expect(created.approval.command).toBe('git diff --stat');

    const aliceList = await listToolApprovals.execute(alice, {} as never);
    expect(aliceList.approvals).toHaveLength(1);
    expect(aliceList.approvals[0]?.command).toBe('git diff --stat');

    const bobList = await listToolApprovals.execute(bob, {} as never);
    expect(bobList.approvals).toEqual([]);

    expect(await projectToolApprovals(bob).allows({
      name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: cwd, input: { command: 'git diff --stat' },
    })).toBe(false);
    expect(await projectToolApprovals(bob).allows({
      name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: cwd, input: { command: 'pwd' },
    })).toBe(false);

    // Bob cannot delete Alice's grant by ID
    const bobRemove = await removeToolApproval.execute(bob, { params: { id: created.approval.id } } as never);
    expect(bobRemove.removed).toBe(false);
    expect((await listToolApprovals.execute(alice, {} as never)).approvals).toHaveLength(1);
  });

  // case: S-369.23
  it('blocks viewer, api-token, and platform-app callers with 403 KB_AUTH_FORBIDDEN', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';
    const cwd = makeRepo();
    const db = new InMemoryDocumentDatabase();

    const viewer = makeCtx(cwd, db, { userId: 'viewer-1', permissions: ['projects:read'] });
    const pat = makeCtx(cwd, db, {
      userId: 'user-alice',
      authSource: 'api-token',
      permissions: ['*'],
    });
    const app = makeCtx(cwd, db, {
      userId: 'app-1',
      authSource: 'platform-app',
      authType: 'machine',
      permissions: ['*'],
    });

    await expect(listToolApprovals.execute(viewer, {} as never)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(addToolApproval.execute(viewer, { body: { command: 'pwd', cwd: '.' } } as never)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(listToolApprovals.execute(pat, {} as never)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(addToolApproval.execute(pat, { body: { command: 'pwd', cwd: '.' } } as never)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(listToolApprovals.execute(app, {} as never)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(listSessionApprovalsHandler.execute(pat, { params: { sessionId: 'sess-1' } } as never)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(deleteSessionApprovalsHandler.execute(viewer, { params: { sessionId: 'sess-1' } } as never)).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
  });

  // case: S-369.21, S-369.22
  it('lists and revokes session grants strictly for the owning user and session', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';
    const cwd = makeRepo();
    const db = new InMemoryDocumentDatabase();

    const alice = makeCtx(cwd, db, {
      userId: 'user-alice',
      permissions: ['plugin:@kb-labs/agents:run'],
    });
    const bob = makeCtx(cwd, db, {
      userId: 'user-bob',
      permissions: ['plugin:@kb-labs/agents:run'],
    });

    const aliceSession = sessionToolApprovals(alice, { sessionId: 'sess-1', workingDir: cwd, accessProfile: 'all' });
    await aliceSession.grantWorkspaceEdits();
    await aliceSession.grantDevCommands();
    await aliceSession.grantCommand({ command: 'git diff --stat', cwd: '.', tier: 'read_only' });

    const listed = await listSessionApprovalsHandler.execute(alice, { params: { sessionId: 'sess-1' } } as never);
    expect(listed.acceptEdits).toBe(true);
    expect(listed.allowDevCommands).toBe(true);
    expect(listed.commands).toHaveLength(1);

    const bobListed = await listSessionApprovalsHandler.execute(bob, { params: { sessionId: 'sess-1' } } as never);
    expect(bobListed.acceptEdits).toBe(false);
    expect(bobListed.allowDevCommands).toBe(false);
    expect(bobListed.commands).toEqual([]);

    await deleteSessionApprovalsHandler.execute(alice, { params: { sessionId: 'sess-1' }, query: { kind: 'edits' } } as never);
    const afterEdits = await listSessionApprovalsHandler.execute(alice, { params: { sessionId: 'sess-1' } } as never);
    expect(afterEdits.acceptEdits).toBe(false);
    expect(afterEdits.allowDevCommands).toBe(true);
    expect(afterEdits.commands).toHaveLength(1);

    await deleteSessionApprovalsHandler.execute(alice, { params: { sessionId: 'sess-1' } } as never);
    const afterAll = await listSessionApprovalsHandler.execute(alice, { params: { sessionId: 'sess-1' } } as never);
    expect(afterAll.allowDevCommands).toBe(false);
    expect(afterAll.commands).toEqual([]);
  });
});
