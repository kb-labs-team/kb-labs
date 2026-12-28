import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { access, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { resolveRuntimeStatePath } from '@kb-labs/sdk/adapters';
import { LocalFsWorkspaceAdapter } from './index.js';

let tmp: string;
let kbHome: string;
let previousKbHome: string | undefined;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'kb-workspace-'));
  kbHome = await mkdtemp(path.join(os.tmpdir(), 'kb-workspace-home-'));
  previousKbHome = process.env.KB_HOME;
  process.env.KB_HOME = kbHome;
});

afterEach(async () => {
  if (previousKbHome === undefined) {
    delete process.env.KB_HOME;
  } else {
    process.env.KB_HOME = previousKbHome;
  }
  await rm(tmp, { recursive: true, force: true });
  await rm(kbHome, { recursive: true, force: true });
});

async function exists(p: string): Promise<boolean> {
  return access(p).then(() => true, () => false);
}

describe('LocalFsWorkspaceAdapter', () => {
  // case: S-211.5
  it('preserves workspace registry parse failures instead of reporting a missing workspace', async () => {
    const registryDir = path.join(tmp, 'registry');
    await mkdir(registryDir, { recursive: true });
    await writeFile(path.join(registryDir, 'ws_broken.json'), '{', 'utf8');
    const adapter = new LocalFsWorkspaceAdapter({ workspace: { cwd: tmp }, registryDir });

    await expect(adapter.getStatus('ws_broken')).rejects.toThrow(SyntaxError);
  });

  it('materializes and attaches workspace', async () => {
    const adapter = new LocalFsWorkspaceAdapter({ workspace: { cwd: tmp } });
    const workspace = await adapter.materialize({ basePath: './demo' });
    expect(workspace.status).toBe('ready');

    const attachment = await adapter.attach({
      workspaceId: workspace.workspaceId,
      environmentId: 'env_1',
    });
    expect(attachment.mountPath).toBe('/workspace');

    const status = await adapter.getStatus(workspace.workspaceId);
    expect(status.status).toBe('attached');
  });

  it('writes the default workspace registry to the project state directory, not the repository', async () => {
    const adapter = new LocalFsWorkspaceAdapter({ workspace: { cwd: tmp } });
    const workspace = await adapter.materialize({ workspaceId: 'ws_default' });

    expect(workspace.rootPath).toBe(await realpath(resolveRuntimeStatePath(tmp, ['runtime', 'workspaces', 'ws_default'])));
    expect(await exists(path.join(resolveRuntimeStatePath(tmp, ['runtime', 'workspace-registry']), 'ws_default.json'))).toBe(true);
    expect(await exists(path.join(tmp, '.kb'))).toBe(false);
  });

  it('keeps explicit directories relative to the project', async () => {
    const adapter = new LocalFsWorkspaceAdapter({
      workspace: { cwd: tmp },
      rootDir: 'ws-root',
      registryDir: 'ws-registry',
    });
    await adapter.materialize({ workspaceId: 'ws_explicit' });

    expect(await exists(path.join(tmp, 'ws-root', 'ws_explicit'))).toBe(true);
    expect(await exists(path.join(tmp, 'ws-registry', 'ws_explicit.json'))).toBe(true);
    expect(await exists(resolveRuntimeStatePath(tmp, ['runtime']))).toBe(false);
  });

  it('rejects path traversal in workspaceId, basePath, and sourceRef', async () => {
    const adapter = new LocalFsWorkspaceAdapter({ workspace: { cwd: tmp } });

    for (const badId of ['', '.', '..', 'a/b', 'a\\b', 'ws..evil', 'ws\0id']) {
      await expect(adapter.materialize({ workspaceId: badId })).rejects.toThrow('Invalid workspace ID');
      await expect(adapter.getStatus(badId)).rejects.toThrow('Invalid workspace ID');
    }

    await expect(adapter.materialize({ basePath: '../outside' })).rejects.toThrow('traversal');
    await expect(adapter.materialize({ basePath: '/etc/passwd' })).rejects.toThrow('traversal');
    await expect(adapter.materialize({ basePath: 'sub\0bad' })).rejects.toThrow('Invalid workspace path');
    await expect(adapter.materialize({ sourceRef: '../outside' })).rejects.toThrow('traversal');
    await expect(adapter.materialize({ sourceRef: 'file:///etc/passwd' })).rejects.toThrow('traversal');

    const outside = await mkdtemp(path.join(os.tmpdir(), 'kb-ws-outside-'));
    try {
      await symlink(outside, path.join(tmp, 'link-out'));
      await expect(adapter.materialize({ basePath: './link-out' })).rejects.toThrow('escapes');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('distinguishes borrowed vs managed ownership and refuses to delete borrowed workspaces', async () => {
    const existingDir = path.join(tmp, 'existing-project');
    await mkdir(existingDir, { recursive: true });
    const registryDir = path.join(tmp, 'registry');
    const rootDir = path.join(tmp, 'managed-root');
    const adapter = new LocalFsWorkspaceAdapter({ workspace: { cwd: tmp }, rootDir, registryDir });

    const borrowed = await adapter.materialize({ workspaceId: 'ws_borrowed', basePath: './existing-project' });
    expect(borrowed.metadata?.ownership).toBe('borrowed');
    expect(borrowed.rootPath).toBe(await realpath(existingDir));
    await expect(adapter.destroy('ws_borrowed')).rejects.toThrow('Cannot delete borrowed workspace');
    expect(await exists(existingDir)).toBe(true);

    const managed = await adapter.materialize({ workspaceId: 'ws_managed' });
    expect(managed.metadata?.ownership).toBe('managed');
    expect(await exists(managed.rootPath!)).toBe(true);
    await adapter.destroy('ws_managed');
    expect(await exists(managed.rootPath!)).toBe(false);
  });

  it('persists records atomically with no leftover temp files and re-validates on read', async () => {
    const registryDir = path.join(tmp, 'registry');
    const rootDir = path.join(tmp, 'managed-root');
    const adapter = new LocalFsWorkspaceAdapter({ workspace: { cwd: tmp }, rootDir, registryDir });
    await adapter.materialize({ workspaceId: 'ws_atomic' });

    expect(await readdir(registryDir)).toEqual(['ws_atomic.json']);

    await writeFile(
      path.join(registryDir, 'ws_forged.json'),
      JSON.stringify({
        workspaceId: 'ws_forged',
        rootPath: '/etc',
        ownership: 'managed',
        status: 'ready',
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    await expect(adapter.getStatus('ws_forged')).rejects.toThrow('escapes workspaceRoot');

    await writeFile(
      path.join(registryDir, 'ws_mismatch.json'),
      JSON.stringify({
        workspaceId: 'ws_other',
        ownership: 'managed',
        status: 'ready',
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    await expect(adapter.getStatus('ws_mismatch')).rejects.toThrow('ID mismatch');
  });
});
