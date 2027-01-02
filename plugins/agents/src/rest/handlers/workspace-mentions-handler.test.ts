/**
 * Real-git / real-filesystem security integration tests for `@`-mentions (`S-509.2`).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../session-controls.js';
import {
  MAX_CONTEXT_REFS,
  MAX_MENTION_RESULTS,
  resolveContextRefsForRun,
  workspaceMentionsHandler,
} from './workspace-mentions-handler.js';

const temps: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function makeCtx(cwd: string): PluginContextV3 {
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    platform: { logger: mockLogger() },
    runtime: {},
  } as unknown as PluginContextV3;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('workspace-mentions-handler (S-509.2)', () => {
  it('lists ranked files/folders/git items, excludes secrets, caps results, and returns 404 on unknown sessionId', async () => {
    const repo = makeDir('kb-m4-mentions-');
    const outside = makeDir('kb-m4-outside-');
    writeFileSync(join(outside, 'escape.txt'), 'OUTSIDE_SECRET', 'utf8');

    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo });

    mkdirSync(join(repo, 'src', 'auth'), { recursive: true });
    mkdirSync(join(repo, '.kb', 'agents'), { recursive: true });
    writeFileSync(join(repo, '.kb', 'agents', 'internal.json'), '{"secret":true}\n', 'utf8');
    const syntheticApiKey = ['sk', '-', '1234567890abcdef', '1234567890abcdef'].join('');
    writeFileSync(join(repo, 'src', 'auth', 'login.ts'), `export const token = "${syntheticApiKey}";\n`, 'utf8');
    writeFileSync(join(repo, '.env'), 'SECRET_KEY=supersecret\n', 'utf8');
    writeFileSync(join(repo, 'id_rsa'), 'PRIVATE KEY', 'utf8');
    writeFileSync(join(repo, 'credentials.json'), '{"pw":"tracked-secret-pw"}\n', 'utf8');
    symlinkSync(join(outside, 'escape.txt'), join(repo, 'src', 'escape-link.ts'));
    for (let i = 0; i < 35; i++) {
      writeFileSync(join(repo, 'src', `file-${i}.ts`), `export const n${i} = ${i};\n`, 'utf8');
    }

    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
    // Modify tracked secret file + normal file to verify @git:diff drops secret chunks.
    writeFileSync(join(repo, 'credentials.json'), '{"pw":"MODIFIED_TRACKED_SECRET_VALUE"}\n', 'utf8');
    writeFileSync(join(repo, 'src', 'auth', 'login.ts'), 'export const ok = 42;\n', 'utf8');

    const ctx = makeCtx(repo);
    const all = await workspaceMentionsHandler.execute(ctx, { query: {} });
    expect(all.items.length).toBeLessThanOrEqual(MAX_MENTION_RESULTS);
    expect(all.truncated).toBe(true);
    expect(all.items.some((i) => i.value === '.env' || i.value === 'id_rsa' || i.value.startsWith('.kb/'))).toBe(false);
    // Escaping symlink MUST NOT appear in @-mentions even inside git repos.
    const symlinkQuery = await workspaceMentionsHandler.execute(ctx, { query: { q: 'escape-link' } });
    expect(symlinkQuery.items.some((i) => i.value.includes('escape-link'))).toBe(false);
    const kbQuery = await workspaceMentionsHandler.execute(ctx, { query: { q: 'internal.json' } });
    expect(kbQuery.items.some((i) => i.value.includes('.kb/'))).toBe(false);

    const gitFiltered = await workspaceMentionsHandler.execute(ctx, { query: { q: 'git' } });
    expect(gitFiltered.items.some((i) => i.kind === 'git' && i.value === 'diff')).toBe(true);
    expect(gitFiltered.items.some((i) => i.kind === 'git' && i.value === 'branch')).toBe(true);

    const loginFiltered = await workspaceMentionsHandler.execute(ctx, { query: { q: 'login' } });
    expect(loginFiltered.items[0]?.kind).toBe('file');
    expect(loginFiltered.items[0]?.value).toBe('src/auth/login.ts');

    // Unknown sessionId fails with 404.
    await expect(
      workspaceMentionsHandler.execute(ctx, { query: { sessionId: 'missing-session-id' } }),
    ).rejects.toThrow(/not found/i);

    // Resolving safe file ref redacts secrets in prompt block.
    const resolved = await resolveContextRefsForRun(repo, [
      { kind: 'file', value: 'src/auth/login.ts' },
      { kind: 'folder', value: 'src/auth' },
      { kind: 'git', value: 'branch' },
    ]);
    expect(resolved.refs).toHaveLength(3);
    expect(resolved.promptBlock).toContain('@file:src/auth/login.ts');
    expect(resolved.promptBlock).not.toContain(syntheticApiKey);
    expect(resolved.promptBlock).toContain('@folder:src/auth/');
    expect(resolved.promptBlock).toContain('Branch: main');

    // Secret file, traversal, and escaping symlink MUST be rejected.
    await expect(resolveContextRefsForRun(repo, [{ kind: 'file', value: '.env' }])).rejects.toThrow(/sensitive/i);
    await expect(resolveContextRefsForRun(repo, [{ kind: 'file', value: '../escape.txt' }])).rejects.toThrow(/traversal/i);
    await expect(resolveContextRefsForRun(repo, [{ kind: 'file', value: 'src/escape-link.ts' }])).rejects.toThrow(/PATH_TRAVERSAL_ERROR|Symlink|outside|forbidden/i);

    // Resolving @git:diff drops secret files completely and keeps normal diffs.
    const gitDiff = await resolveContextRefsForRun(repo, [{ kind: 'git', value: 'diff' }]);
    expect(gitDiff.promptBlock).toContain('src/auth/login.ts');
    expect(gitDiff.promptBlock).not.toContain('MODIFIED_TRACKED_SECRET_VALUE');
    expect(gitDiff.promptBlock).not.toContain('credentials.json');

    // Secured non-owner CANNOT query mentions for another user's sessionId.
    const ownerCtx = {
      ...ctx,
      hostContext: { securedMode: true, authContext: { source: 'browser-session', userId: 'usr_owner' } },
      caller: {
        authenticated: true,
        userId: 'usr_owner',
        permissions: ['plugin:@kb-labs/agents:read'],
        hasPermission: (p: string) => p === 'plugin:@kb-labs/agents:read',
      },
    } as unknown as PluginContextV3;
    const otherCtx = {
      ...ctx,
      hostContext: { securedMode: true, authContext: { source: 'browser-session', userId: 'usr_other' } },
      caller: {
        authenticated: true,
        userId: 'usr_other',
        permissions: ['plugin:@kb-labs/agents:read'],
        hasPermission: (p: string) => p === 'plugin:@kb-labs/agents:read',
      },
    } as unknown as PluginContextV3;
    const sOwned = await createProjectSessionManager(ownerCtx).createSession({ mode: 'execute', task: 'Owned', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(repo, sOwned.id, { ownerUserId: 'usr_owner', origin: { kind: 'studio' } });
    await expect(
      workspaceMentionsHandler.execute(otherCtx, { query: { sessionId: sOwned.id } }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN');

    // Exceeding MAX_CONTEXT_REFS returns canonical HTTP 400 (NEVER 500 KB_PLUGIN_CONTRACT_VIOLATION).
    const tooMany = Array.from({ length: MAX_CONTEXT_REFS + 1 }, (_, i) => ({
      kind: 'file' as const,
      value: `src/file-${i}.ts`,
    }));
    await expect(resolveContextRefsForRun(repo, tooMany)).rejects.toSatisfy((err: unknown) => {
      const env = toErrorEnvelope(err);
      return err instanceof PluginError && err.statusCode === 400 && env.code === 'KB_RUNTIME_INPUT_INVALID';
    });
  });
});
