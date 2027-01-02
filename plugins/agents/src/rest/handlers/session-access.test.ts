/**
 * Real-filesystem tests for `assertSessionAccess` (`S-509.3`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../session-controls.js';
import { assertSessionAccess } from './session-access.js';

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-m4-sess-access-'));
  temps.push(dir);
  return dir;
}

function makeCtx(cwd: string, opts: { secured?: boolean; userId?: string; perms?: string[] } = {}): PluginContextV3 {
  const perms = new Set(opts.perms ?? ['plugin:@kb-labs/agents:read', 'plugin:@kb-labs/agents:run']);
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    hostContext: opts.secured
      ? { securedMode: true, authContext: { source: 'browser-session', userId: opts.userId ?? 'usr_owner' } }
      : undefined,
    caller: opts.secured
      ? {
          authenticated: true,
          userId: opts.userId ?? 'usr_owner',
          permissions: [...perms],
          hasPermission: (p: string) => perms.has('*') || perms.has(p),
        }
      : undefined,
    platform: { logger: mockLogger() },
    runtime: {},
  } as unknown as PluginContextV3;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('session-access (S-509.3)', () => {
  // case: S-509.3
  it('enforces 404 existence, automation deny, and fail-closed secured owner matching', async () => {
    const cwd = makeDir();
    const localCtx = makeCtx(cwd);
    const manager = createProjectSessionManager(localCtx);

    await expect(
      assertSessionAccess(localCtx, 'missing-session', { capability: 'read', actionLabel: 'read session' }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 404);

    const owned = await manager.createSession({ mode: 'execute', task: 'Owned task', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, owned.id, { ownerUserId: 'usr_owner', origin: { kind: 'studio' } });

    const auto = await manager.createSession({ mode: 'execute', task: 'Workflow run', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, auto.id, { ownerUserId: 'usr_owner', origin: { kind: 'workflow' } });

    // Local mode allows owner session and denies mutating automation session.
    const allowedLocal = await assertSessionAccess(localCtx, owned.id, { capability: 'run', actionLabel: 'edit turns' });
    expect(allowedLocal.session.id).toBe(owned.id);
    await expect(
      assertSessionAccess(localCtx, auto.id, { capability: 'run', allowAutomation: false, actionLabel: 'edit turns' }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403);

    // Secured mode allows owner and rejects non-owner with 403 KB_AUTH_FORBIDDEN.
    const ownerCtx = makeCtx(cwd, { secured: true, userId: 'usr_owner' });
    const otherCtx = makeCtx(cwd, { secured: true, userId: 'usr_other' });
    await expect(
      assertSessionAccess(ownerCtx, owned.id, { capability: 'read', actionLabel: 'read session' }),
    ).resolves.toMatchObject({ session: { id: owned.id } });
    await expect(
      assertSessionAccess(otherCtx, owned.id, { capability: 'read', actionLabel: 'read session' }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN');
  });
});
