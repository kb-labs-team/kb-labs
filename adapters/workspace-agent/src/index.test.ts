import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@kb-labs/sdk', () => ({
  getHostServiceAddress: vi.fn(() => 'http://127.0.0.1:4000'),
}));

import { AgentWorkspaceAdapter } from './index.js';

describe('S-385.1 AgentWorkspaceAdapter containment', () => {
  let cacheDir: string;
  let outsideDir: string;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), 'kb-ws-agent-cache-'));
    outsideDir = await mkdtemp(join(tmpdir(), 'kb-ws-agent-outside-'));
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(cacheDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  function mockDispatchFiles(files: Array<{ path: string; content: string }>) {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ result: files }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as typeof globalThis.fetch;
  }

  // case: S-385.1
  it('writes valid relative files inside the workspace root', async () => {
    mockDispatchFiles([{ path: 'src/hello.ts', content: 'export const ok = true;\n' }]);
    const adapter = new AgentWorkspaceAdapter({ cacheDir, internalSecret: 's' });
    const desc = await adapter.materialize({ workspaceId: 'ws_safe_1', sourceRef: '.' });
    if (!desc.rootPath) {
      throw new Error('Expected materialized workspace descriptor to include rootPath');
    }
    expect(await readFile(join(desc.rootPath, 'src/hello.ts'), 'utf8')).toBe('export const ok = true;\n');
  });

  // case: S-385.1
  it.each(['../escape', 'a/b', '.', '..', 'bad\\seg', 'null\0id', ''])('rejects unsafe workspaceId %j', async (workspaceId) => {
    mockDispatchFiles([]);
    const adapter = new AgentWorkspaceAdapter({ cacheDir, internalSecret: 's' });
    await expect(adapter.materialize({ workspaceId, sourceRef: '.' })).rejects.toThrow();
  });

  // case: S-385.1
  it.each(['../evil.txt', '/etc/passwd', 'a\\b.txt', 'a\0b.txt', ''])('rejects unsafe file path %j', async (badPath) => {
    mockDispatchFiles([{ path: badPath, content: 'pwn' }]);
    const adapter = new AgentWorkspaceAdapter({ cacheDir, internalSecret: 's' });
    await expect(adapter.materialize({ workspaceId: 'ws_bad_path', sourceRef: '.' })).rejects.toThrow();
  });

  // case: S-385.1
  it('refuses to overwrite a symlink pointing outside the workspace', async () => {
    const targetFile = join(outsideDir, 'victim.txt');
    await writeFile(targetFile, 'original', 'utf8');

    const adapter = new AgentWorkspaceAdapter({ cacheDir, internalSecret: 's' });
    mockDispatchFiles([{ path: 'seed.txt', content: 'ok' }]);
    const seeded = await adapter.materialize({ workspaceId: 'ws_symlink', sourceRef: '.' });
    if (!seeded.rootPath) {
      throw new Error('Expected seeded workspace descriptor to include rootPath');
    }
    await symlink(targetFile, join(seeded.rootPath, 'escape.txt'));

    mockDispatchFiles([{ path: 'escape.txt', content: 'overwritten' }]);
    await expect(adapter.materialize({ workspaceId: 'ws_symlink', sourceRef: '.' })).rejects.toThrow(/symlink/i);
    expect(await readFile(targetFile, 'utf8')).toBe('original');
  });
});
