import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { WorktreeWorkspaceAdapter } from './index.js';
import { manifest } from './manifest.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn(), lstatSync: vi.fn(), mkdirSync: vi.fn(), readdirSync: vi.fn(), symlinkSync: vi.fn(), rmSync: vi.fn() };
});

// These unit cases use virtual project/platform roots. Real-path ownership
// checks against the filesystem are exercised by the integration fixtures.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, realpath: vi.fn(async (file: string) => file) };
});

vi.mock('node:child_process', () => ({
  exec: vi.fn((_cmd: string, _opts: unknown, cb: (err: null, res: { stdout: string }) => void) =>
    cb(null, { stdout: '' })
  ),
  execFile: vi.fn((_file: string, args: string[], _opts: unknown, cb: (err: null, res: { stdout: string; stderr: string }) => void) => {
    const stdout = (args[0] === 'rev-parse' && args.includes('--verify'))
      || args.join(' ') === 'rev-parse HEAD'
      ? 'a'.repeat(40)
      : '';
    cb(null, { stdout, stderr: '' });
  }),
  spawn: vi.fn(),
}));

describe('WorktreeWorkspaceAdapter', () => {
  it('should export createAdapter factory', async () => {
    const { createAdapter } = await import('./index.js');
    expect(typeof createAdapter).toBe('function');
  });

  it('should create adapter with default config', () => {
    const adapter = new WorktreeWorkspaceAdapter();
    expect(adapter).toBeDefined();
    expect(typeof adapter.materialize).toBe('function');
    expect(typeof adapter.release).toBe('function');
    expect(typeof adapter.getStatus).toBe('function');
    expect(typeof adapter.getCapabilities).toBe('function');
  });

  it('should return capabilities', () => {
    const adapter = new WorktreeWorkspaceAdapter();
    const caps = adapter.getCapabilities();
    expect(caps.supportsAttach).toBe(true);
    expect(caps.supportsRelease).toBe(true);
  });

  it('should return released status for unknown workspace', async () => {
    const adapter = new WorktreeWorkspaceAdapter();
    const status = await adapter.getStatus('nonexistent');
    expect(status.status).toBe('released');
  });

  it('should reject invalid branch names', async () => {
    const adapter = new WorktreeWorkspaceAdapter();
    await expect(
      adapter.materialize({ sourceRef: 'main; rm -rf /' })
    ).rejects.toThrow('Invalid branch name');
  });

  describe('toolDistPaths config', () => {
    it('defaults to [cli/bin/dist]', () => {
      const adapter = new WorktreeWorkspaceAdapter();
      expect((adapter as unknown as Record<string, unknown>).toolDistPaths).toEqual(['cli/bin/dist']);
    });

    it('explicit toolDistPaths overrides default', () => {
      const adapter = new WorktreeWorkspaceAdapter({ toolDistPaths: ['tools/foo/dist', 'tools/bar/dist'] });
      expect((adapter as unknown as Record<string, unknown>).toolDistPaths).toEqual(['tools/foo/dist', 'tools/bar/dist']);
    });

    it('toolDistPaths: [] disables all symlinking', () => {
      const adapter = new WorktreeWorkspaceAdapter({ toolDistPaths: [] });
      expect((adapter as unknown as Record<string, unknown>).toolDistPaths).toEqual([]);
    });
  });

  // case: S-198.6
  it('uses explicit owning project and platform roots for materialization', async () => {
    const projectRoot = '/consumer/repository';
    const platformRoot = '/opt/kb-platform';
    const worktreePath = `${projectRoot}/.worktrees/wt_explicit`;
    vi.mocked(existsSync).mockImplementation((p) => {
      if (String(p) === `${projectRoot}/.worktrees`) {return true;}
      if (String(p) === worktreePath) {return false;}
      if (String(p) === `${platformRoot}/cli/bin/dist`) {return true;}
      if (String(p) === `${worktreePath}/cli/bin/dist`) {return false;}
      return false;
    });
    const adapter = new WorktreeWorkspaceAdapter({ initSubmodules: false, installDeps: false });

    await adapter.materialize({
      workspaceId: 'wt_explicit',
      sourceRef: 'main',
      projectRoot,
      platformRoot,
    }).catch(() => {});

    expect(vi.mocked(symlinkSync)).toHaveBeenCalledWith(
      `${platformRoot}/cli/bin/dist`, `${worktreePath}/cli/bin/dist`, 'dir',
    );
  });

  describe('symlinkDistFromPlatform', () => {
    beforeEach(() => {
      vi.mocked(existsSync).mockReset();
      vi.mocked(mkdirSync).mockReset();
      vi.mocked(symlinkSync).mockReset();
    });

    afterEach(() => {
      vi.mocked(existsSync).mockReset();
    });

    it('symlinks cli/bin/dist from platform into worktree by default', async () => {
      const repoRoot = '/platform';
      // worktreeBaseDir = repoRoot + '/.worktrees', worktreePath = worktreeBaseDir + '/' + workspaceId
      const worktreePath = `${repoRoot}/.worktrees/wt_test`;

      vi.mocked(existsSync).mockImplementation((p) => {
        if (String(p) === `${repoRoot}/.worktrees`) {return true;}
        if (String(p) === worktreePath) {return false;} // not reused
        if (String(p) === `${repoRoot}/cli/bin/dist`) {return true;}
        if (String(p) === `${worktreePath}/cli/bin/dist`) {return false;}
        return false;
      });

      const adapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
        initSubmodules: false,
        installDeps: false,
      });

      await adapter.materialize({ workspaceId: 'wt_test', sourceRef: 'main' }).catch(() => {
        // git worktree add will fail in test — that's fine, we only care about symlink calls
      });

      const calls = vi.mocked(symlinkSync).mock.calls;
      const cliDistCall = calls.find(([src]) => String(src).endsWith('cli/bin/dist'));
      expect(cliDistCall).toBeDefined();
      expect(String(cliDistCall![0])).toBe(`${repoRoot}/cli/bin/dist`);
      expect(String(cliDistCall![1])).toBe(`${worktreePath}/cli/bin/dist`);
    });

    it('skips symlinking when toolDistPaths is empty', async () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const adapter = new WorktreeWorkspaceAdapter({
        toolDistPaths: [],
        initSubmodules: false,
        installDeps: false,
      });

      await adapter.materialize({ workspaceId: 'wt_empty', sourceRef: 'main' }).catch(() => {});

      expect(vi.mocked(symlinkSync)).not.toHaveBeenCalled();
    });

    it('skips symlink when platform dist does not exist', async () => {
      const repoRoot = '/platform';
      const worktreePath = '/worktrees/wt_nodist';

      vi.mocked(existsSync).mockImplementation((p) => {
        if (String(p) === '/platform/.worktrees') {return true;}
        if (String(p) === worktreePath) {return false;}
        if (String(p) === `${repoRoot}/cli/bin/dist`) {return false;} // not built
        return false;
      });

      const adapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
        initSubmodules: false,
        installDeps: false,
      });

      await adapter.materialize({ workspaceId: 'wt_nodist', sourceRef: 'main' }).catch(() => {});

      expect(vi.mocked(symlinkSync)).not.toHaveBeenCalled();
    });

    it('skips symlink when worktree dist already exists', async () => {
      const repoRoot = '/platform';
      const worktreePath = `${repoRoot}/.worktrees/wt_exists`;

      vi.mocked(existsSync).mockImplementation((p) => {
        if (String(p) === `${repoRoot}/.worktrees`) {return true;}
        if (String(p) === worktreePath) {return false;}
        if (String(p) === `${repoRoot}/cli/bin/dist`) {return true;}
        if (String(p) === `${worktreePath}/cli/bin/dist`) {return true;} // already there
        return false;
      });

      const adapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
        initSubmodules: false,
        installDeps: false,
      });

      await adapter.materialize({ workspaceId: 'wt_exists', sourceRef: 'main' }).catch(() => {});

      expect(vi.mocked(symlinkSync)).not.toHaveBeenCalled();
    });
  });

  describe('symlinkEnvFromRoot', () => {
    beforeEach(() => {
      vi.mocked(existsSync).mockReset();
      vi.mocked(lstatSync).mockReset();
      vi.mocked(mkdirSync).mockReset();
      vi.mocked(symlinkSync).mockReset();
    });

    afterEach(() => {
      vi.mocked(existsSync).mockReset();
      vi.mocked(lstatSync).mockReset();
    });

    it('symlinks root .env into worktree when symlinkRootEnv is enabled and root .env is a regular file', async () => {
      const repoRoot = '/platform';
      const worktreePath = `${repoRoot}/.worktrees/wt_env`;

      vi.mocked(existsSync).mockImplementation((p) => {
        if (String(p) === `${repoRoot}/.worktrees`) {return true;}
        if (String(p) === worktreePath) {return false;}
        if (String(p) === `${repoRoot}/.env`) {return true;}
        if (String(p) === `${worktreePath}/.env`) {return false;}
        return false;
      });
      vi.mocked(lstatSync).mockReturnValue({
        isFile: () => true,
        isSymbolicLink: () => false,
      } as ReturnType<typeof lstatSync>);

      const adapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
        symlinkRootEnv: true,
        initSubmodules: false,
        installDeps: false,
        toolDistPaths: [],
      });

      await adapter.materialize({ workspaceId: 'wt_env', sourceRef: 'main' }).catch(() => {});

      const calls = vi.mocked(symlinkSync).mock.calls;
      const envCall = calls.find(([src]) => String(src).endsWith('.env'));
      expect(envCall).toBeDefined();
      expect(String(envCall![0])).toBe(`${repoRoot}/.env`);
      expect(String(envCall![1])).toBe(`${worktreePath}/.env`);
    });

    it('skips symlink when root .env does not exist', async () => {
      const repoRoot = '/platform';
      const worktreePath = `${repoRoot}/.worktrees/wt_noenv`;

      vi.mocked(existsSync).mockImplementation((p) => {
        if (String(p) === `${repoRoot}/.worktrees`) {return true;}
        if (String(p) === worktreePath) {return false;}
        if (String(p) === `${repoRoot}/.env`) {return false;}
        return false;
      });
      vi.mocked(lstatSync).mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      const adapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
        symlinkRootEnv: true,
        initSubmodules: false,
        installDeps: false,
        toolDistPaths: [],
      });

      await adapter.materialize({ workspaceId: 'wt_noenv', sourceRef: 'main' }).catch(() => {});

      expect(vi.mocked(symlinkSync)).not.toHaveBeenCalled();
    });

    it('skips symlink when worktree .env already exists', async () => {
      const repoRoot = '/platform';
      const worktreePath = `${repoRoot}/.worktrees/wt_envexists`;

      vi.mocked(existsSync).mockImplementation((p) => {
        if (String(p) === `${repoRoot}/.worktrees`) {return true;}
        if (String(p) === worktreePath) {return false;}
        if (String(p) === `${repoRoot}/.env`) {return true;}
        if (String(p) === `${worktreePath}/.env`) {return true;}
        return false;
      });
      vi.mocked(lstatSync).mockReturnValue({
        isFile: () => true,
        isSymbolicLink: () => false,
      } as ReturnType<typeof lstatSync>);

      const adapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
        symlinkRootEnv: true,
        initSubmodules: false,
        installDeps: false,
        toolDistPaths: [],
      });

      await adapter.materialize({ workspaceId: 'wt_envexists', sourceRef: 'main' }).catch(() => {});

      expect(vi.mocked(symlinkSync)).not.toHaveBeenCalled();
    });

    // case: S-433.7
    it('does not auto-symlink root .env by default, skips symlinked .env when opted in, and strips sensitive secrets during pnpm install', async () => {
      const repoRoot = '/platform';
      const worktreePath = `${repoRoot}/.worktrees/wt_env_default`;
      vi.mocked(existsSync).mockImplementation((p) => {
        if (String(p) === `${repoRoot}/.worktrees`) {return true;}
        if (String(p) === worktreePath) {return false;}
        if (String(p) === `${repoRoot}/.env`) {return true;}
        return false;
      });
      vi.mocked(lstatSync).mockReturnValue({
        isFile: () => true,
        isSymbolicLink: () => false,
      } as ReturnType<typeof lstatSync>);

      // Default config must NOT symlink .env
      const defaultAdapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
        initSubmodules: false,
        installDeps: false,
        toolDistPaths: [],
      });
      await defaultAdapter.materialize({ workspaceId: 'wt_env_default', sourceRef: 'main' }).catch(() => {});
      expect(vi.mocked(symlinkSync)).not.toHaveBeenCalled();

      // Opted-in with symlinked .env must skip via lstatSync
      vi.mocked(lstatSync).mockReturnValue({
        isFile: () => false,
        isSymbolicLink: () => true,
      } as ReturnType<typeof lstatSync>);
      const optedInAdapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
        symlinkRootEnv: true,
        initSubmodules: false,
        installDeps: false,
        toolDistPaths: [],
      });
      await optedInAdapter.materialize({ workspaceId: 'wt_env_symlink', sourceRef: 'main' }).catch(() => {});
      expect(vi.mocked(symlinkSync)).not.toHaveBeenCalled();

      // Sensitive secrets must be stripped from pnpm install env
      const secretKeys = [
        'SOPS_AGE_KEY',
        'SOPS_AGE_KEY_FILE',
        'KB_AUTH_SECRET',
        'KB_RUNTIME_TOKEN',
        'KB_PROJECT_RUNTIME_TOKEN',
        'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD',
        'KB_API_TOKEN',
        'KB_RAW_CONFIG_JSON',
        'GIT_SSH_COMMAND',
        'GIT_ASKPASS',
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_SYSTEM',
        'GIT_CONFIG_NOSYSTEM',
      ];
      const previous = new Map<string, string | undefined>();
      for (const key of secretKeys) {
        previous.set(key, process.env[key]);
        process.env[key] = `secret-${key}`;
      }
      try {
        const { execFile } = await import('node:child_process');
        const execFileMock = vi.mocked(execFile);
        execFileMock.mockClear();
        const installAdapter = new WorktreeWorkspaceAdapter({
          workspace: { projectRoot: repoRoot, platformRoot: repoRoot },
          initSubmodules: false,
          installDeps: true,
          toolDistPaths: [],
        });
        await installAdapter.materialize({ workspaceId: 'wt_env_strip', sourceRef: 'main' }).catch(() => {});
        const pnpmCall = execFileMock.mock.calls.find(([file]) => String(file) === 'pnpm');
        expect(pnpmCall).toBeDefined();
        const passedEnv = (pnpmCall![2] as { env?: NodeJS.ProcessEnv }).env;
        expect(passedEnv).toBeDefined();
        for (const key of secretKeys) {
          expect(passedEnv![key]).toBeUndefined();
        }
      } finally {
        for (const [key, value] of previous) {
          if (value === undefined) { delete process.env[key]; }
          else { process.env[key] = value; }
        }
      }
    });
  });

  describe('per-request installDeps override', () => {
    // case: S-420.4
    it('skips pnpm install when request.installDeps is false and runs it by default when omitted', async () => {
      const { execFile } = await import('node:child_process');
      const execFileMock = vi.mocked(execFile);
      execFileMock.mockClear();
      vi.mocked(existsSync).mockReturnValue(false);

      const adapter = new WorktreeWorkspaceAdapter({
        initSubmodules: false,
        installDeps: true,
        toolDistPaths: [],
      });

      await adapter.materialize({
        workspaceId: 'wt_no_install',
        sourceRef: 'main',
        projectRoot: '/consumer/repo',
        installDeps: false,
      }).catch(() => {});

      const noInstallCalls = execFileMock.mock.calls.filter(([file]) => String(file) === 'pnpm');
      expect(noInstallCalls).toHaveLength(0);

      execFileMock.mockClear();
      await adapter.materialize({
        workspaceId: 'wt_default_install',
        sourceRef: 'main',
        projectRoot: '/consumer/repo',
      }).catch(() => {});

      const defaultInstallCalls = execFileMock.mock.calls.filter(
        ([file, args]) => String(file) === 'pnpm' && Array.isArray(args) && args.includes('install'),
      );
      expect(defaultInstallCalls).toHaveLength(1);
    });
  });

  describe('hardening regression tests', () => {
    it('keeps status active while refCount > 0, floors refCount at 0, and blocks destroy while referenced', async () => {
      const adapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: '/repo', platformRoot: '/platform' },
        initSubmodules: false,
        installDeps: false,
        toolDistPaths: [],
      });
      const records = Reflect.get(adapter, 'records') as Map<string, {
        workspaceId: string;
        worktreePath: string;
        branch: string;
        status: string;
        createdAt: string;
        refCount: number;
        repoRoot: string;
        worktreeBaseDir: string;
      }>;
      vi.mocked(existsSync).mockReturnValue(true);
      records.set('wt_ref', {
        workspaceId: 'wt_ref',
        worktreePath: '/repo/.worktrees/wt_ref',
        branch: 'main',
        status: 'ready',
        createdAt: new Date().toISOString(),
        refCount: 2,
        repoRoot: '/repo',
        worktreeBaseDir: '/repo/.worktrees',
      });

      await adapter.release('wt_ref');
      expect(records.get('wt_ref')?.refCount).toBe(1);
      expect((await adapter.getStatus('wt_ref')).status).toBe('ready');
      await expect(adapter.destroy('wt_ref')).rejects.toThrow('still in use');

      await adapter.release('wt_ref');
      expect(records.get('wt_ref')?.refCount).toBe(0);
      expect((await adapter.getStatus('wt_ref')).status).toBe('released');

      await adapter.release('wt_ref');
      expect(records.get('wt_ref')?.refCount).toBe(0);

      await adapter.destroy('wt_ref');
      expect(records.has('wt_ref')).toBe(false);
    });

    it('serializes concurrent materialize() calls for the same workspace', async () => {
      const { execFile } = await import('node:child_process');
      const execFileMock = vi.mocked(execFile);
      const originalImpl = execFileMock.getMockImplementation();
      let inFlight = 0;
      let maxInFlight = 0;

      execFileMock.mockImplementation(((
        _file: string,
        args: string[],
        _opts: unknown,
        cb: (err: null, res: { stdout: string; stderr: string }) => void,
      ) => {
        if (args[0] === 'worktree' && args[1] === 'add') {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          setTimeout(() => {
            inFlight -= 1;
            cb(null, { stdout: '', stderr: '' });
          }, 20);
          return {} as ReturnType<typeof execFile>;
        }
        const stdout = (args[0] === 'rev-parse' && args.includes('--verify'))
          || args.join(' ') === 'rev-parse HEAD'
          ? 'a'.repeat(40)
          : '';
        cb(null, { stdout, stderr: '' });
        return {} as ReturnType<typeof execFile>;
      }) as typeof execFile);

      vi.mocked(existsSync).mockReturnValue(false);
      const adapter = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: '/repo', platformRoot: '/platform' },
        initSubmodules: false,
        installDeps: false,
        toolDistPaths: [],
      });

      try {
        await Promise.all([
          adapter.materialize({ workspaceId: 'wt_conc_1', sourceRef: 'main' }).catch(() => {}),
          adapter.materialize({ workspaceId: 'wt_conc_2', sourceRef: 'main' }).catch(() => {}),
        ]);
        expect(maxInFlight).toBe(1);
      } finally {
        if (originalImpl) {
          execFileMock.mockImplementation(originalImpl);
        }
      }
    });

    it('rejects toolDistPaths traversal attempts', async () => {
      const adapterTraversal = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: '/repo', platformRoot: '/platform' },
        toolDistPaths: ['../outside/dist'],
      });
      await expect(
        adapterTraversal.materialize({ workspaceId: 'wt_bad_dist', sourceRef: 'main' }),
      ).rejects.toThrow('Invalid toolDistPath');

      const adapterAbsolute = new WorktreeWorkspaceAdapter({
        workspace: { projectRoot: '/repo', platformRoot: '/platform' },
        toolDistPaths: ['/etc/passwd'],
      });
      await expect(
        adapterAbsolute.materialize({ workspaceId: 'wt_abs_dist', sourceRef: 'main' }),
      ).rejects.toThrow('Invalid toolDistPath');
    });
  });

  it('manifest.id matches package.json name', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string };
    expect(manifest.id).toBe(pkg.name);
  });
});
