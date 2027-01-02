/**
 * Zero-mock full-path security & git-diff integration tests (`S-511.1`, `S-511.2`, `S-511.3`).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectSessionManager } from '../../core/index.js';
import {
  MAX_FILE_VIEW_BYTES,
  isSecretWorkspacePath,
  sessionFileHandler,
  sessionFilesListHandler,
  sessionGitDiffHandler,
} from './session-workspace-files-handler.js';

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
    platform: {
      logger: mockLogger(),
    },
    runtime: {},
  } as unknown as PluginContextV3;
}

async function createRepoSession() {
  const root = makeDir('kb-m2-repo-');
  const outside = makeDir('kb-m2-outside-');
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');

  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });

  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });

  writeFileSync(join(root, '.gitignore'), 'node_modules/\n', 'utf8');
  writeFileSync(join(root, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
  writeFileSync(join(root, '.env.example'), 'API_URL=http://localhost:3000\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root });

  // Sensitive files, symlink escape, oversized file, PNG & SVG
  writeFileSync(join(root, '.env'), 'SECRET=top-secret\n', 'utf8');
  writeFileSync(join(root, 'id_rsa'), 'PRIVATE KEY', 'utf8');
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n', 'utf8');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'escape.txt'));
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(MAX_FILE_VIEW_BYTES + 20_000), 'utf8');

  const fakeToken = ['kbl', 'pat', 'deadbeef1234567890'].join('_');
  writeFileSync(join(root, 'src', 'tok.txt'), `token=${fakeToken}\n`, 'utf8');

  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  writeFileSync(join(root, 'assets', 'dot.png'), pngBytes);
  writeFileSync(join(root, 'assets', 'icon.svg'), '<svg><script>alert(1)</script></svg>', 'utf8');

  // Tracked edit containing synthetic secret + untracked file
  writeFileSync(join(root, 'src', 'app.ts'), `export const value = 2;\n// ${fakeToken}\n`, 'utf8');
  writeFileSync(join(root, 'src', 'new-file.ts'), 'export const added = true;\n', 'utf8');

  const ctx = makeCtx(root);
  const manager = createProjectSessionManager(ctx);
  const session = await manager.createSession({ name: 'm2-test', agentId: 'orchestrator', workingDir: root });
  return { ctx, sessionId: session.id, fakeToken };
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('session workspace file & git-diff handlers (S-511.1, S-511.2, S-511.3)', () => {
  // case: S-511.1
  it('enforces secret denylist, symlink escape protection, truncation, redaction, PNG raster & SVG-as-text', async () => {
    expect(isSecretWorkspacePath('apps/web/.env.local')).toBe(true);
    expect(isSecretWorkspacePath('.env.example')).toBe(false);
    expect(isSecretWorkspacePath('keys/prod.pem')).toBe(true);
    expect(isSecretWorkspacePath('.ssh/id_ed25519')).toBe(true);

    const { ctx, sessionId, fakeToken } = await createRepoSession();

    const normal = await sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: 'src/app.ts' } });
    expect(normal.isBinary).toBe(false);
    expect(normal.content).toContain('export const value = 2;');
    expect(normal.content).not.toContain(fakeToken);

    const envExample = await sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: '.env.example' } });
    expect(envExample.content).toContain('API_URL=');

    const tok = await sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: 'src/tok.txt' } });
    expect(tok.content).not.toContain(fakeToken);

    const big = await sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: 'big.txt' } });
    expect(big.truncated).toBe(true);
    expect(big.content.length).toBe(MAX_FILE_VIEW_BYTES);

    const png = await sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: 'assets/dot.png' } });
    expect(png.isImage).toBe(true);
    expect(png.mimeType).toBe('image/png');
    expect(png.imageDataUrl).toMatch(/^data:image\/png;base64,/);

    // SVG must NEVER be returned as imageDataUrl.
    const svg = await sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: 'assets/icon.svg' } });
    expect(svg.isImage).toBe(false);
    expect(svg.imageDataUrl).toBeUndefined();
    expect(svg.content).toContain('<svg>');

    await expect(sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: '.env' } })).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: 'id_rsa' } })).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: 'escape.txt' } })).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    await expect(sessionFileHandler.execute(ctx, { params: { sessionId }, query: { path: '../secret.txt' } })).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
  });

  // case: S-511.2
  it('lists workspace files excluding .env, .git, node_modules, and supports substring filtering', async () => {
    const { ctx, sessionId } = await createRepoSession();

    const all = await sessionFilesListHandler.execute(ctx, { params: { sessionId }, query: {} });
    const paths = all.files.map((f) => f.path);
    expect(paths).toContain('src/app.ts');
    expect(paths).toContain('.env.example');
    expect(paths).not.toContain('.env');
    expect(paths).not.toContain('id_rsa');
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false);

    const filtered = await sessionFilesListHandler.execute(ctx, { params: { sessionId }, query: { q: 'APP.TS', limit: '5' } });
    expect(filtered.files.map((f) => f.path)).toEqual(['src/app.ts']);
  });

  // case: S-511.3
  it('returns multi-runner git diff across tracked edits and untracked files, skips .env, and redacts secrets', async () => {
    const { ctx, sessionId, fakeToken } = await createRepoSession();

    const diff = await sessionGitDiffHandler.execute(ctx, { params: { sessionId }, query: {} });
    expect(diff.available).toBe(true);
    expect(diff.branch).toBe('main');

    const byPath = new Map(diff.files.map((f) => [f.filePath, f]));
    expect(byPath.has('src/app.ts')).toBe(true);
    expect(byPath.get('src/app.ts')?.diff).not.toContain(fakeToken);
    expect(byPath.has('src/new-file.ts')).toBe(true);
    expect(byPath.get('src/new-file.ts')?.untracked).toBe(true);
    expect(byPath.has('.env')).toBe(false);
    expect(byPath.has('id_rsa')).toBe(false);
    expect(diff.diffStats.files).toBe(diff.files.length);
  });
});
