/**
 * Zero-mock full-path security & error-contract integration tests (`S-483.10`, `S-483.11`).
 * Exercises real `SessionManager`, real `SessionControls`, real `ChangeStore`,
 * real disk temp workspaces, and real `@kb-labs/agents` manifest declarations.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectSessionManager } from '../../../core/index.js';
import { ChangeStore } from '../../../history/index.js';
import { manifest } from '../../../manifest.js';
import { RunManager } from '../../run-manager.js';
import { SessionControls } from '../../session-controls.js';
import { deleteHandler, editHandler, enqueueHandler } from '../session-queue-handler.js';
import rollbackHandler from '../rollback-handler.js';
import { getRunHandler, listRunsHandler } from '../session-runs-handler.js';

const temps: string[] = [];
const originalSecret = process.env.GATEWAY_INTERNAL_SECRET;

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agents-m1a-sec-'));
  temps.push(dir);
  return dir;
}

function makeCtx(
  cwd: string,
  options: {
    userId: string;
    permissions: string[];
    secured?: boolean;
    canApprove?: boolean;
    authSource?: string;
    authType?: string;
  },
): PluginContextV3 {
  const perms = new Set(options.permissions);
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    platform: {
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      eventBus: { publish: async () => {}, subscribe: () => () => {} },
    },
    caller: {
      authenticated: true,
      userId: options.userId,
      permissions: [...perms],
      hasPermission: (p: string) => perms.has('*') || perms.has(p),
      requirePermission: (p: string) => {
        if (!perms.has('*') && !perms.has(p)) {
          const err = new Error(`Missing permission ${p}`) as Error & { code?: string };
          err.code = 'KB_AUTH_FORBIDDEN';
          throw err;
        }
      },
    },
    hostContext: {
      host: 'rest',
      tenantId: 'tenant-a',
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

describe('Agents M1a security boundaries & structured run errors (S-483.10, S-483.11)', () => {
  // case: S-483.11
  it('declares Tier-2 read capability (defaultGrant: member), removes legacy /settings/mcp/* routes, and preserves inspector queryKey', () => {
    const permissions = manifest.rbac?.permissions ?? [];
    const readPerm = permissions.find((p) => p.id === 'read');
    expect(readPerm).toMatchObject({ id: 'read', defaultGrant: 'member' });

    const routes = manifest.rest?.routes ?? [];
    expect(routes.some((r) => r.path.startsWith('/settings/mcp'))).toBe(false);

    const findRoute = (method: string, path: string) =>
      routes.find((r) => r.method === method && r.path === path);

    expect(findRoute('POST', '/sessions/:sessionId/queue')?.requiredPermissions).toEqual(['plugin:@kb-labs/agents:run']);
    expect(findRoute('PATCH', '/sessions/:sessionId/queue/:id')?.requiredPermissions).toEqual(['plugin:@kb-labs/agents:run']);
    expect(findRoute('DELETE', '/sessions/:sessionId/queue/:id')?.requiredPermissions).toEqual(['plugin:@kb-labs/agents:run']);
    expect(findRoute('POST', '/sessions/:sessionId/rollback')?.requiredPermissions).toEqual([
      'plugin:@kb-labs/agents:run',
      'plugin:@kb-labs/agents:fs-write',
    ]);
    expect(findRoute('GET', '/sessions/:sessionId/runs')?.requiredPermissions).toEqual(['plugin:@kb-labs/agents:read']);
    expect(findRoute('GET', '/sessions/:sessionId/runs/:agentId')?.requiredPermissions).toEqual(['plugin:@kb-labs/agents:read']);
    expect(findRoute('GET', '/sessions/:sessionId/net-diff')?.requiredPermissions).toEqual(['plugin:@kb-labs/agents:read']);
    expect(findRoute('PUT', '/settings/skills/:name')?.requiredPermissions).toEqual(['plugins:write']);
    expect(findRoute('PUT', '/settings/instructions/file')?.requiredPermissions).toEqual(['plugins:write']);
    expect(manifest.ws?.channels?.[0]?.requiredPermissions).toEqual(['plugin:@kb-labs/agents:read']);
    expect(manifest.studio?.pages?.[0]?.queryKeys).toContain('inspector');
  });

  // case: S-483.10
  it('blocks viewers and non-owner developers from mutating another user message queue in secured mode', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';
    const cwd = makeWorkspace();
    const alice = makeCtx(cwd, {
      userId: 'user-alice',
      permissions: ['plugin:@kb-labs/agents:read', 'plugin:@kb-labs/agents:run'],
    });
    const bob = makeCtx(cwd, {
      userId: 'user-bob',
      permissions: ['plugin:@kb-labs/agents:read', 'plugin:@kb-labs/agents:run'],
    });
    const viewer = makeCtx(cwd, {
      userId: 'user-viewer',
      permissions: ['plugin:@kb-labs/agents:read'],
    });

    const manager = createProjectSessionManager(alice);
    const session = await manager.createSession({
      mode: 'execute',
      task: 'Alice active chat',
      agentId: 'orchestrator',
    });
    await SessionControls.saveProvenance(cwd, session.id, {
      ownerUserId: 'user-alice',
      origin: { kind: 'studio' },
    });
    const runId = 'alice-run-1';
    await RunManager.register(
      runId,
      'Alice active chat',
      { agentId: 'orchestrator', stop: () => {}, injectUserContext: () => {} } as never,
      manager,
      session.id,
      cwd,
    );
    await RunManager.updateStatus(runId, 'running');
    await SessionControls.startRun(cwd, session.id, runId);
    try {
      await expect(
        enqueueHandler.execute(viewer, { params: { sessionId: session.id }, body: { id: 'msg-1', text: 'inject' } } as never),
      ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

      await expect(
        enqueueHandler.execute(bob, { params: { sessionId: session.id }, body: { id: 'msg-1', text: 'inject' } } as never),
      ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

      await expect(
        editHandler.execute(bob, { params: { sessionId: session.id, id: 'msg-1' }, body: { text: 'tamper' } } as never),
      ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

      await expect(
        deleteHandler.execute(viewer, { params: { sessionId: session.id, id: 'msg-1' } } as never),
      ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

      // Owner succeeds on the real SessionControls queue.
      const queued = await enqueueHandler.execute(alice, {
        params: { sessionId: session.id },
        body: { id: 'msg-owner-1', text: 'follow up' },
      } as never);
      expect(queued.outcome).toBe('queued');
      expect(queued.pendingMessages).toHaveLength(1);
    } finally {
      await SessionControls.finishRun(cwd, session.id, runId, 'completed');
      await RunManager.updateStatus(runId, 'completed');
    }
  });

  // case: S-483.10
  it('enforces run + fs-write on rollback and restores real file contents on disk for authorized callers', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';
    const cwd = makeWorkspace();
    const targetFile = join(cwd, 'notes.txt');
    writeFileSync(targetFile, 'original line\n', 'utf8');

    const dev = makeCtx(cwd, {
      userId: 'user-dev',
      permissions: ['plugin:@kb-labs/agents:read', 'plugin:@kb-labs/agents:run', 'plugin:@kb-labs/agents:fs-write'],
    });
    const runOnly = makeCtx(cwd, {
      userId: 'user-dev',
      permissions: ['plugin:@kb-labs/agents:read', 'plugin:@kb-labs/agents:run'],
    });
    const viewer = makeCtx(cwd, {
      userId: 'user-viewer',
      permissions: ['plugin:@kb-labs/agents:read'],
    });

    const manager = createProjectSessionManager(dev);
    const session = await manager.createSession({
      mode: 'execute',
      task: 'Rollback test',
      agentId: 'orchestrator',
    });
    await SessionControls.saveProvenance(cwd, session.id, {
      ownerUserId: 'user-dev',
      origin: { kind: 'studio' },
    });

    const store = new ChangeStore(cwd);
    const change = await store.save({
      sessionId: session.id,
      agentId: 'orchestrator',
      runId: 'run-rb-1',
      filePath: 'notes.txt',
      operation: 'write',
      beforeContent: 'original line\n',
      afterContent: 'modified line\n',
    });
    writeFileSync(targetFile, 'modified line\n', 'utf8');

    await expect(
      rollbackHandler.execute(viewer, { params: { sessionId: session.id }, body: { changeIds: [change.id] } } as never),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

    await expect(
      rollbackHandler.execute(runOnly, { params: { sessionId: session.id }, body: { changeIds: [change.id] } } as never),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

    // File must remain untouched after denied attempts.
    expect(readFileSync(targetFile, 'utf8')).toBe('modified line\n');

    const result = await rollbackHandler.execute(dev, {
      params: { sessionId: session.id },
      body: { changeIds: [change.id] },
    } as never);
    expect(result.success).toBe(true);
    expect(result.rolledBack).toBe(1);
    expect(readFileSync(targetFile, 'utf8')).toBe('original line\n');
  });

  // case: S-483.11
  it('returns structured 404/400 errors on runs handlers, enforces read capability, and accepts vendor IDs with dots/colons', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';
    const cwd = makeWorkspace();
    const viewer = makeCtx(cwd, {
      userId: 'user-viewer',
      permissions: ['plugin:@kb-labs/agents:read'],
    });
    const noPerms = makeCtx(cwd, {
      userId: 'user-none',
      permissions: [],
    });

    const manager = createProjectSessionManager(viewer);
    const session = await manager.createSession({
      mode: 'execute',
      task: 'Runs test',
      agentId: 'orchestrator',
    });
    await SessionControls.saveProvenance(cwd, session.id, {
      ownerUserId: 'user-viewer',
      origin: { kind: 'studio' },
    });

    await expect(
      listRunsHandler.execute(noPerms, { params: { sessionId: session.id } } as never),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });

    const listed = await listRunsHandler.execute(viewer, { params: { sessionId: session.id } } as never);
    expect(listed.runs).toEqual([]);

    await expect(
      getRunHandler.execute(viewer, { params: { sessionId: 'missing-session-id', agentId: 'worker-1' } } as never),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' });

    await expect(
      getRunHandler.execute(viewer, { params: { sessionId: session.id, agentId: '../etc/passwd' } } as never),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });

    await expect(
      getRunHandler.execute(viewer, { params: { sessionId: session.id, agentId: 'worker.sub:123' } } as never),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' });
  });
});
