import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deleteSessionApprovalsHandler,
  listSessionApprovalsHandler,
} from './session-approvals-handler.js';
import { sessionToolApprovals } from '../../core/tools/session-tool-approvals.js';

const temps: string[] = [];
const originalSecret = process.env.GATEWAY_INTERNAL_SECRET;

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'session-approvals-handler-'));
  temps.push(dir);
  return dir;
}

function makeCtx(
  cwd: string,
  db: InMemoryDocumentDatabase,
  options: { userId?: string; permissions?: string[] } = {},
): PluginContextV3 {
  const perms = new Set(options.permissions ?? ['plugin:@kb-labs/agents:run']);
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-1',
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
      tenantId: 'tenant-a',
      securedMode: true,
      canApprove: true,
      authContext: { source: 'browser-session' },
      headers: {
        'x-kb-auth-source': 'browser-session',
        'x-kb-auth-type': 'user',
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

describe('session-approvals-handler', () => {
  // case: S-369.21
  it('rejects missing sessionId and missing human userId', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';
    const cwd = makeRepo();
    const db = new InMemoryDocumentDatabase();
    const alice = makeCtx(cwd, db, { userId: 'user-alice' });
    const anonymous = makeCtx(cwd, db, { userId: undefined });

    await expect(listSessionApprovalsHandler.execute(alice, { params: {} } as never))
      .rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
    await expect(deleteSessionApprovalsHandler.execute(alice, { params: {} } as never))
      .rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
    await expect(listSessionApprovalsHandler.execute(anonymous, { params: { sessionId: 'sess-1' } } as never))
      .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(deleteSessionApprovalsHandler.execute(anonymous, { params: { sessionId: 'sess-1' } } as never))
      .rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
  });

  // case: S-369.22
  it('returns default accessProfile and supports revoking a single command grant by id', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';
    const cwd = makeRepo();
    const db = new InMemoryDocumentDatabase();
    const alice = makeCtx(cwd, db, { userId: 'user-alice' });

    const store = sessionToolApprovals(alice, { sessionId: 'sess-2', workingDir: cwd, accessProfile: 'all' });
    const grant = await store.grantCommand({ command: 'git status', cwd: '.', tier: 'read_only' });
    await store.grantDevCommands();

    const listed = await listSessionApprovalsHandler.execute(alice, { params: { sessionId: 'sess-2' } } as never);
    expect(listed.accessProfile).toBe('all');
    expect(listed.allowDevCommands).toBe(true);
    expect(listed.commands).toHaveLength(1);

    const revokedOne = await deleteSessionApprovalsHandler.execute(
      alice,
      { params: { sessionId: 'sess-2' }, query: { id: grant.id } } as never,
    );
    expect(revokedOne.removed).toBe(1);

    const after = await listSessionApprovalsHandler.execute(alice, { params: { sessionId: 'sess-2' } } as never);
    expect(after.commands).toEqual([]);
    expect(after.allowDevCommands).toBe(true);

    const revokedDev = await deleteSessionApprovalsHandler.execute(
      alice,
      { params: { sessionId: 'sess-2' }, query: { kind: 'dev_commands' } } as never,
    );
    expect(revokedDev.removed).toBeGreaterThanOrEqual(1);
    expect((await listSessionApprovalsHandler.execute(alice, { params: { sessionId: 'sess-2' } } as never)).allowDevCommands).toBe(false);
  });
});
