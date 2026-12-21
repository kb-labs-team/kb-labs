import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IProcessExecutor, ProcessResult } from '@kb-labs/core-platform/adapters';
import { PermissionError } from '@kb-labs/plugin-contracts';
import {
  DANGEROUS_INJECTION_ENV_KEYS,
  PLATFORM_SECRET_ENV_KEYS,
  sanitizeChildEnv,
} from '../sandbox/sanitize-env.js';
import { createShellAPI } from '../api/shell.js';
import { createArtifactsAPI } from '../api/artifacts.js';

function okResult(): ProcessResult {
  return {
    processId: 'p-1',
    code: 0,
    stdout: 'ok',
    stderr: '',
    ok: true,
    terminationReason: 'completed',
    attempts: 1,
    usage: {
      wallTimeMs: 1,
      cpuMs: 0,
      peakMemoryMb: 1,
      processCount: 1,
      stdoutBytes: 2,
      stderrBytes: 0,
    },
  };
}

function createMockExecutor(): IProcessExecutor {
  return {
    capabilities: () => ({
      platform: 'other',
      processGroups: true,
      hardMemoryLimit: false,
      hardCpuLimit: false,
      processTreeAccounting: true,
      maxProcesses: false,
    }),
    execute: vi.fn(async () => okResult()),
    cancel: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
}

const identity = { executionId: 'exec-s384', requestId: 'req-s384', pluginId: 'test-plugin' };

describe('S-384.2 child env sanitization and shell allowlist enforcement', () => {
  // case: S-384.2
  it('strips platform secrets, *_INTERNAL_SECRET, and dangerous injection vars from baseEnv', () => {
    const baseEnv: Record<string, string> = {
      PATH: '/usr/bin',
      NODE_ENV: 'production',
      KB_IPC_SOCKET: '/tmp/ipc.sock',
      CUSTOM_INTERNAL_SECRET: 'custom-secret',
    };
    for (const key of PLATFORM_SECRET_ENV_KEYS) {
      baseEnv[key] = `secret-${key}`;
    }
    for (const key of DANGEROUS_INJECTION_ENV_KEYS) {
      baseEnv[key] = `inject-${key}`;
    }

    const sanitized = sanitizeChildEnv(baseEnv);

    expect(sanitized.PATH).toBe('/usr/bin');
    expect(sanitized.NODE_ENV).toBe('production');
    expect(sanitized.KB_IPC_SOCKET).toBe('/tmp/ipc.sock');
    expect(sanitized.CUSTOM_INTERNAL_SECRET).toBeUndefined();
    for (const key of PLATFORM_SECRET_ENV_KEYS) {
      expect(sanitized[key]).toBeUndefined();
    }
    for (const key of DANGEROUS_INJECTION_ENV_KEYS) {
      expect(sanitized[key]).toBeUndefined();
    }
  });

  // case: S-384.2
  it('rejects explicit dangerous injection overrides case-insensitively and strips secret overrides', () => {
    expect(() =>
      sanitizeChildEnv({ PATH: '/usr/bin' }, { NODE_OPTIONS: '--require /tmp/evil.js' }),
    ).toThrow(PermissionError);

    expect(() =>
      sanitizeChildEnv({ PATH: '/usr/bin' }, { ld_preload: '/tmp/evil.so' }),
    ).toThrow(PermissionError);

    expect(() =>
      sanitizeChildEnv({ PATH: '/usr/bin' }, { DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' }),
    ).toThrow(PermissionError);

    const sanitized = sanitizeChildEnv(
      { PATH: '/usr/bin' },
      {
        GATEWAY_INTERNAL_SECRET: 'leak',
        KB_HOST_CONTROL_TOKEN: 'leak-token',
        FOO_INTERNAL_SECRET: 'leak-foo',
        SAFE_VAR: 'ok',
      },
    );
    expect(sanitized.GATEWAY_INTERNAL_SECRET).toBeUndefined();
    expect(sanitized.KB_HOST_CONTROL_TOKEN).toBeUndefined();
    expect(sanitized.FOO_INTERNAL_SECRET).toBeUndefined();
    expect(sanitized.SAFE_VAR).toBe('ok');
  });

  // case: S-384.2
  it('blocks basename bypasses and dangerous/secret env overrides in createShellAPI', async () => {
    const executor = createMockExecutor();
    const shell = createShellAPI({
      pluginId: identity.pluginId,
      permissions: { shell: { allow: ['git'] } },
      cwd: process.cwd(),
      processExecutor: executor,
      processIdentity: identity,
    });

    await expect(shell.exec('/tmp/evil/git', ['status'])).rejects.toBeInstanceOf(PermissionError);
    await expect(shell.exec('./evil/git', ['status'])).rejects.toBeInstanceOf(PermissionError);
    await expect(shell.exec('..\\evil\\git', ['status'])).rejects.toBeInstanceOf(PermissionError);
    await expect(shell.exec('.', [])).rejects.toBeInstanceOf(PermissionError);
    await expect(shell.exec('..', [])).rejects.toBeInstanceOf(PermissionError);

    await expect(
      shell.exec('git', ['status'], { env: { NODE_OPTIONS: '--require /tmp/evil.js' } }),
    ).rejects.toBeInstanceOf(PermissionError);

    await expect(
      shell.exec('git', ['status'], { env: { GATEWAY_INTERNAL_SECRET: 'leak' } }),
    ).rejects.toBeInstanceOf(PermissionError);

    expect(executor.execute).not.toHaveBeenCalled();

    await expect(shell.exec('git', ['status'], { env: { GIT_PAGER: 'cat' } })).resolves.toMatchObject({ ok: true });
    expect(executor.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: 'git',
      env: expect.objectContaining({ GIT_PAGER: 'cat' }),
    }));
  });

  // case: S-384.2
  it('always sanitizes process.env, blocks dangerous override-only keys, and enforces shell cwd containment', async () => {
    const prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    const prevSockToken = process.env.KB_PLATFORM_SOCKET_TOKEN;
    const prevSockPath = process.env.KB_PLATFORM_SOCKET_PATH;
    process.env.GATEWAY_INTERNAL_SECRET = 'host-gw-secret';
    process.env.KB_PLATFORM_SOCKET_TOKEN = 'host-sock-token';
    process.env.KB_PLATFORM_SOCKET_PATH = '/tmp/kb-ipc-test/sock';

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-shell-cwd-'));
    const subDir = path.join(root, 'sub');
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-shell-outside-'));
    await fs.mkdir(subDir, { recursive: true });
    const symlinkEscape = path.join(root, 'link-out');
    await fs.symlink(outside, symlinkEscape);

    try {
      const executor = createMockExecutor();
      const shell = createShellAPI({
        pluginId: identity.pluginId,
        permissions: { shell: { allow: ['git'] } },
        cwd: root,
        processExecutor: executor,
        processIdentity: identity,
      });

      // Even without explicit env overrides, host secrets must be stripped.
      await shell.exec('git', ['status']);
      const passedEnv = (executor.execute as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.env as Record<string, string>;
      expect(passedEnv.GATEWAY_INTERNAL_SECRET).toBeUndefined();
      expect(passedEnv.KB_PLATFORM_SOCKET_TOKEN).toBeUndefined();
      expect(passedEnv.KB_PLATFORM_SOCKET_PATH).toBeUndefined();

      // Override-only dangerous keys must be blocked when passed explicitly.
      for (const key of ['PATH', 'GIT_SSH_COMMAND', 'GIT_EXEC_PATH', 'NODE_PATH', 'PYTHONPATH', 'ZDOTDIR']) {
        await expect(shell.exec('git', ['status'], { env: { [key]: '/evil' } })).rejects.toBeInstanceOf(PermissionError);
      }

      // Escaping cwd (absolute, traversal, or symlink) must be rejected.
      await expect(shell.exec('git', ['status'], { cwd: outside })).rejects.toBeInstanceOf(PermissionError);
      await expect(shell.exec('git', ['status'], { cwd: '../outside' })).rejects.toBeInstanceOf(PermissionError);
      await expect(shell.exec('git', ['status'], { cwd: path.join(symlinkEscape, 'nested') })).rejects.toBeInstanceOf(PermissionError);

      // Inside cwd works.
      await expect(shell.exec('git', ['status'], { cwd: subDir })).resolves.toMatchObject({ ok: true });
    } finally {
      if (prevSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; } else { process.env.GATEWAY_INTERNAL_SECRET = prevSecret; }
      if (prevSockToken === undefined) { delete process.env.KB_PLATFORM_SOCKET_TOKEN; } else { process.env.KB_PLATFORM_SOCKET_TOKEN = prevSockToken; }
      if (prevSockPath === undefined) { delete process.env.KB_PLATFORM_SOCKET_PATH; } else { process.env.KB_PLATFORM_SOCKET_PATH = prevSockPath; }
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe('S-385.1 artifacts API containment and symlink guards', () => {
  const tempRoots: string[] = [];

  async function makeSandboxDirs(): Promise<{ root: string; outdir: string; outside: string }> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-artifacts-s385-'));
    tempRoots.push(root);
    const outdir = path.join(root, 'out');
    const outside = path.join(root, 'outside');
    await fs.mkdir(outdir, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    return { root, outdir, outside };
  }

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  // case: S-385.1
  it('rejects empty, null-byte, backslash, absolute, and traversal artifact paths', async () => {
    const { outdir } = await makeSandboxDirs();
    const artifacts = createArtifactsAPI({ outdir, pluginId: 'test-plugin' });
    const badNames = ['', '../secret.txt', 'sub/../../secret.txt', '/etc/passwd', 'sub\\file.txt', 'bad\0name.txt'];

    for (const bad of badNames) {
      expect(() => artifacts.path(bad)).toThrow(PermissionError);
      await expect(artifacts.write(bad, 'nope')).rejects.toBeInstanceOf(PermissionError);
      await expect(artifacts.read(bad)).rejects.toBeInstanceOf(PermissionError);
      await expect(artifacts.readBuffer(bad)).rejects.toBeInstanceOf(PermissionError);
      await expect(artifacts.exists(bad)).rejects.toBeInstanceOf(PermissionError);
    }
  });

  // case: S-385.1
  it('allows normal nested files inside outdir', async () => {
    const { outdir } = await makeSandboxDirs();
    const artifacts = createArtifactsAPI({ outdir, pluginId: 'test-plugin' });

    const written = await artifacts.write('nested/report.txt', 'safe-content');
    expect(written).toBe(path.join(path.resolve(outdir), 'nested/report.txt'));
    await expect(artifacts.exists('nested/report.txt')).resolves.toBe(true);
    await expect(artifacts.read('nested/report.txt')).resolves.toBe('safe-content');
    const bytes = await artifacts.readBuffer('nested/report.txt');
    expect(new TextDecoder().decode(bytes)).toBe('safe-content');
  });

  // case: S-385.1
  it('blocks symlink and dangling-symlink escapes outside outdir', async () => {
    const { outdir, outside } = await makeSandboxDirs();
    const secretFile = path.join(outside, 'secret.txt');
    await fs.writeFile(secretFile, 'top-secret', 'utf-8');

    const fileLink = path.join(outdir, 'link-secret.txt');
    await fs.symlink(secretFile, fileLink);

    const dirLink = path.join(outdir, 'link-dir');
    await fs.symlink(outside, dirLink);

    const danglingLink = path.join(outdir, 'dangling.txt');
    await fs.symlink(path.join(outside, 'created-via-symlink.txt'), danglingLink);

    const artifacts = createArtifactsAPI({ outdir, pluginId: 'test-plugin' });

    await expect(artifacts.read('link-secret.txt')).rejects.toBeInstanceOf(PermissionError);
    await expect(artifacts.readBuffer('link-secret.txt')).rejects.toBeInstanceOf(PermissionError);
    await expect(artifacts.write('link-secret.txt', 'overwrite')).rejects.toBeInstanceOf(PermissionError);
    await expect(artifacts.exists('link-secret.txt')).rejects.toBeInstanceOf(PermissionError);

    await expect(artifacts.write('link-dir/new.txt', 'escape')).rejects.toBeInstanceOf(PermissionError);
    await expect(artifacts.read('link-dir/secret.txt')).rejects.toBeInstanceOf(PermissionError);

    await expect(artifacts.write('dangling.txt', 'escape')).rejects.toBeInstanceOf(PermissionError);

    await expect(fs.readFile(secretFile, 'utf-8')).resolves.toBe('top-secret');
    await expect(fs.access(path.join(outside, 'created-via-symlink.txt'))).rejects.toThrow();
    await expect(fs.access(path.join(outside, 'new.txt'))).rejects.toThrow();

    // Synchronous path() must also reject symlink escapes.
    expect(() => artifacts.path('link-secret.txt')).toThrow(PermissionError);
    expect(() => artifacts.path('link-dir/new.txt')).toThrow(PermissionError);
    expect(() => artifacts.path('dangling.txt')).toThrow(PermissionError);
  });

  // case: S-385.1
  it('recursively lists nested artifacts and skips symlinks', async () => {
    const { outdir, outside } = await makeSandboxDirs();
    const secretFile = path.join(outside, 'secret.txt');
    await fs.writeFile(secretFile, 'secret', 'utf-8');
    await fs.symlink(secretFile, path.join(outdir, 'leak-link.txt'));
    await fs.symlink(outside, path.join(outdir, 'leak-dir'));

    const artifacts = createArtifactsAPI({ outdir, pluginId: 'test-plugin' });
    await artifacts.write('top.txt', '1');
    await artifacts.write('a/b/deep.txt', '22');

    const listed = await artifacts.list();
    expect(listed.map((item) => item.name).sort()).toEqual(['a/b/deep.txt', 'top.txt']);
  });
});
