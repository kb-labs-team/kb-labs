/**
 * Real-filesystem integration tests for server-side full-history chat search (`S-509.5`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../session-controls.js';
import { searchSessionsHandler } from './search-sessions-handler.js';

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-m4-search-'));
  temps.push(dir);
  return dir;
}

function makeCtx(cwd: string, options: { secured?: boolean; userId?: string; permissions?: string[] } = {}): PluginContextV3 {
  const perms = new Set(options.permissions ?? ['plugin:@kb-labs/agents:read']);
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    hostContext: options.secured
      ? { securedMode: true, authContext: { source: 'browser-session', userId: options.userId ?? 'usr_a' } }
      : undefined,
    caller: options.secured
      ? {
          authenticated: true,
          userId: options.userId ?? 'usr_a',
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

describe('search-sessions-handler (S-509.5)', () => {
  it('ranks title > task > message, redacts secrets in snippets, respects archived filter and secured caller scope', async () => {
    const cwd = makeDir();
    const ctxA = makeCtx(cwd, { secured: true, userId: 'usr_a' });
    const ctxB = makeCtx(cwd, { secured: true, userId: 'usr_b' });
    const manager = createProjectSessionManager(ctxA);

    const sTitle = await manager.createSession({ mode: 'execute', task: 'Misc work', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, sTitle.id, { ownerUserId: 'usr_a', origin: { kind: 'studio' } });
    await SessionControls.organize(cwd, sTitle.id, { name: 'Phoenix rollout plan' });

    const sTask = await manager.createSession({ mode: 'execute', task: 'Investigate phoenix latency', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, sTask.id, { ownerUserId: 'usr_a', origin: { kind: 'studio' } });

    const sMsg = await manager.createSession({ mode: 'execute', task: 'General chat', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, sMsg.id, { ownerUserId: 'usr_a', origin: { kind: 'studio' } });
    await manager.createUserTurn(sMsg.id, 'Check logs', 'run-msg-1');
    const secret = ['sk', '-', '1234567890abcdef', '1234567890abcdef'].join('');
    await manager.storeTurnSnapshot(sMsg.id, {
      id: 'turn-msg-1-assistant',
      type: 'assistant',
      sequence: 2,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      steps: [
        {
          type: 'text',
          id: 't1',
          timestamp: new Date().toISOString(),
          role: 'assistant',
          content: `Found phoenix error with token ${secret} in worker`,
        },
      ],
      metadata: { agentId: 'orchestrator', runId: 'run-msg-1' },
    });

    const sArchived = await manager.createSession({ mode: 'execute', task: 'Old phoenix note', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, sArchived.id, { ownerUserId: 'usr_a', origin: { kind: 'studio' } });
    await SessionControls.organize(cwd, sArchived.id, { archived: true });

    // Secret-in-title redaction & auto-truncated >50-char task prefix MUST NOT match as title.
    const longTask = `Investigate phoenix latency ${secret} across every worker node in cluster`;
    const sLong = await manager.createSession({ mode: 'execute', task: longTask, agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, sLong.id, { ownerUserId: 'usr_a', origin: { kind: 'studio' } });

    // Unowned session (missing ownerUserId) MUST fail closed for non-admins in secured mode.
    const sUnowned = await manager.createSession({ mode: 'execute', task: 'Unowned phoenix secret', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, sUnowned.id, { origin: { kind: 'studio' } });

    // Empty and >200-char queries return canonical HTTP 400 (never 500 KB_PLUGIN_CONTRACT_VIOLATION).
    await expect(searchSessionsHandler.execute(ctxA, { query: { q: '   ' } })).rejects.toSatisfy((err: unknown) => {
      const env = toErrorEnvelope(err);
      return err instanceof PluginError && err.statusCode === 400 && env.code === 'KB_RUNTIME_INPUT_INVALID';
    });
    await expect(searchSessionsHandler.execute(ctxA, { query: { q: 'a'.repeat(205) } })).rejects.toSatisfy((err: unknown) => {
      const env = toErrorEnvelope(err);
      return err instanceof PluginError && err.statusCode === 400 && env.code === 'KB_RUNTIME_INPUT_INVALID';
    });

    const active = await searchSessionsHandler.execute(ctxA, { query: { q: 'phoenix', archived: 'false' } });
    expect(active.matches[0]?.sessionId).toBe(sTitle.id);
    expect(active.matches[0]?.matchField).toBe('title');
    const longMatch = active.matches.find((m) => m.sessionId === sLong.id);
    expect(longMatch?.matchField).toBe('task');
    expect(longMatch?.name).not.toContain(secret);
    expect(longMatch?.task).not.toContain(secret);
    const msgMatch = active.matches.find((m) => m.sessionId === sMsg.id);
    expect(msgMatch?.matchField).toBe('message');
    expect(msgMatch?.matchSnippet).not.toContain(secret);
    // Unowned session MUST NOT appear to non-admin caller.
    expect(active.matches.some((m) => m.sessionId === sUnowned.id)).toBe(false);

    // Boolean secret oracle: searching for the raw secret token MUST return 0 matches!
    const secretProbe = await searchSessionsHandler.execute(ctxA, { query: { q: secret } });
    expect(secretProbe.matches).toEqual([]);

    const archived = await searchSessionsHandler.execute(ctxA, { query: { q: 'phoenix', archived: 'true' } });
    expect(archived.matches.map((m) => m.sessionId)).toEqual([sArchived.id]);

    // Different user in secured mode sees 0 sessions owned by usr_a.
    const otherUser = await searchSessionsHandler.execute(ctxB, { query: { q: 'phoenix' } });
    expect(otherUser.matches).toEqual([]);
  });
});
