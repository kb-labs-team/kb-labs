import { describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerEnvironmentAdapter } from './index.js';

describe('S-385.2 DockerEnvironmentAdapter hardening', () => {
  // case: S-385.2
  it('applies hardened runtime flags and strips control secrets from forwarded env', async () => {
    const execDocker = vi.fn<(args: string[]) => Promise<string>>(async () => 'container-hardened\n');
    const adapter = new DockerEnvironmentAdapter({
      workspace: { cwd: '/repo' },
      execDocker,
    });

    await adapter.create({
      runId: 'hardened-run',
      env: {
        SAFE_FLAG: 'enabled',
        GATEWAY_INTERNAL_SECRET: 'secret-1',
        GATEWAY_JWT_SECRET: 'secret-2',
        KB_STATE_DAEMON_SECRET: 'secret-3',
        KB_HOST_CONTROL_TOKEN: 'secret-4',
        KB_REGISTRY_SIGNING_KEY: 'secret-5',
      },
    });

    const runArgs = execDocker.mock.calls[0]?.[0];
    expect(runArgs).toBeDefined();
    if (!runArgs) { throw new Error('expected docker run args'); }
    expect(runArgs).toContain('--read-only');
    expect(runArgs).toContain('--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m');
    expect(runArgs).toContain('--memory=512m');
    expect(runArgs).toContain('--memory-swap=512m');
    expect(runArgs).toContain('--cpus=1');
    expect(runArgs).toContain('--ulimit=nofile=1024:1024');
    expect(runArgs).toContain('--security-opt=no-new-privileges:true');
    expect(runArgs).toContain('--cap-drop=ALL');
    expect(runArgs).toContain('--pids-limit=256');
    expect(runArgs).toContain('--network=none');
    expect(runArgs).toContain('SAFE_FLAG=enabled');

    for (const secretKey of [
      'GATEWAY_INTERNAL_SECRET',
      'GATEWAY_JWT_SECRET',
      'KB_STATE_DAEMON_SECRET',
      'KB_HOST_CONTROL_TOKEN',
      'KB_REGISTRY_SIGNING_KEY',
    ]) {
      expect(runArgs.some((arg) => arg.startsWith(`${secretKey}=`))).toBe(false);
    }
  });

  // case: S-385.2
  it('blocks sensitive host bind-mounts in both create() and start()', async () => {
    const execDocker = vi.fn(async () => 'ok');
    const adapter = new DockerEnvironmentAdapter({ execDocker });

    for (const badWorkspace of ['/', '/etc', '/var/run/docker.sock', '/run/docker.sock', '/proc', '/sys', '/root', '/home/dev/.ssh']) {
      await expect(
        adapter.create({ runId: 'bad-mount', workspacePath: badWorkspace }),
      ).rejects.toThrow('Disallowed host bind-mount path');
    }

    for (const badMount of [
      '/',
      '/etc',
      '/etc/passwd',
      '/var/run/docker.sock',
      '/run/docker.sock',
      '/proc',
      '/sys',
      '/root',
      '~/.ssh',
      '/Users/dev/.ssh/id_rsa',
      '/repo,readonly=false',
    ]) {
      const { environmentId } = await adapter.reserve({ runId: 'bad-start-mount' });
      await expect(
        adapter.start(environmentId, {
          workspacePath: '/repo',
          executionPolicy: {
            mounts: [{ path: badMount, access: 'read-only' }],
            environment: {},
          },
        }),
      ).rejects.toThrow('Disallowed host bind-mount path');
    }

    expect(execDocker).not.toHaveBeenCalled();
  });

  // case: S-385.2
  it('does not leak arbitrary process.env values into container args', async () => {
    const previous = process.env.KB_S385_HOST_ONLY_SECRET;
    process.env.KB_S385_HOST_ONLY_SECRET = 'must-not-leak';
    try {
      const execDocker = vi.fn<(args: string[]) => Promise<string>>(async () => 'container-env\n');
      const adapter = new DockerEnvironmentAdapter({ execDocker });
      await adapter.create({ runId: 'no-raw-env' });
      const runArgs = execDocker.mock.calls[0]?.[0];
      expect(runArgs).toBeDefined();
      if (!runArgs) { throw new Error('expected docker run args'); }
      expect(runArgs.some((arg) => arg.includes('KB_S385_HOST_ONLY_SECRET'))).toBe(false);
    } finally {
      if (previous === undefined) {
        delete process.env.KB_S385_HOST_ONLY_SECRET;
      } else {
        process.env.KB_S385_HOST_ONLY_SECRET = previous;
      }
    }
  });

  // case: S-385.2
  it('blocks secret and injection env vars case-insensitively, defaults --user, and validates image in create()', async () => {
    const execDocker = vi.fn<(args: string[]) => Promise<string>>(async () => 'container-8b\n');
    const adapter = new DockerEnvironmentAdapter({ execDocker });

    await adapter.create({
      runId: 'run\r\n--privileged\0id',
      templateId: 'tpl\n1',
      env: {
        SAFE: 'ok',
        kb_auth_secret: 's1',
        KB_PROJECT_RUNTIME_TOKEN: 's2',
        KB_RUNTIME_TOKEN: 's3',
        SOPS_AGE_KEY_FILE: '/keys/age.txt',
        CUSTOM_INTERNAL_SECRET: 's4',
        node_options: '--require evil',
        NODE_REPL_EXTERNAL_MODULE: 'evil',
        LD_PRELOAD: '/evil.so',
        LD_LIBRARY_PATH: '/evil',
        DYLD_INSERT_LIBRARIES: '/evil.dylib',
        DYLD_LIBRARY_PATH: '/evil',
        DYLD_FRAMEWORK_PATH: '/evil',
        BASH_ENV: '/evil.sh',
        ENV: '/evil.sh',
        PROMPT_COMMAND: 'evil',
      },
    });

    const runArgs = execDocker.mock.calls[0]?.[0];
    expect(runArgs).toBeDefined();
    if (!runArgs) { throw new Error('expected docker run args'); }
    expect(runArgs).toContain('--user=10001:10001');
    expect(runArgs).toContain('SAFE=ok');
    expect(runArgs).toContain('kb.run_id=run--privilegedid');
    expect(runArgs).toContain('kb.template_id=tpl1');
    for (const arg of runArgs) {
      if (arg.includes('=') && !arg.startsWith('--') && !arg.startsWith('kb.')) {
        expect(arg).toBe('SAFE=ok');
      }
    }

    const customAdapter = new DockerEnvironmentAdapter({ execDocker, user: '2000:2000' });
    await customAdapter.create({ runId: 'custom-user' });
    const customArgs = execDocker.mock.calls[1]?.[0];
    expect(customArgs).toBeDefined();
    if (!customArgs) { throw new Error('expected docker run args'); }
    expect(customArgs).toContain('--user=2000:2000');

    await expect(
      adapter.create({ runId: 'bad-image', image: '--privileged' }),
    ).rejects.toThrow('Disallowed Docker image');
  });

  // case: S-385.2
  it('blocks credential file segments and symlinks to sensitive paths with missing leaf segments', async () => {
    const execDocker = vi.fn(async () => 'ok');
    const adapter = new DockerEnvironmentAdapter({ execDocker });

    for (const badPath of ['/repo/.env', '/repo/.npmrc', '/repo/.netrc', '/repo/.git-credentials']) {
      await expect(
        adapter.create({ runId: 'cred-file', workspacePath: badPath }),
      ).rejects.toThrow('Disallowed host bind-mount path');
    }

    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-8b-'));
    try {
      const linkToEtc = join(dir, 'etc-link');
      symlinkSync('/etc', linkToEtc);
      mkdirSync(join(dir, 'normal'), { recursive: true });
      await expect(
        adapter.create({ runId: 'symlink-escape', workspacePath: join(linkToEtc, 'nonexistent-sub', 'file') }),
      ).rejects.toThrow('Disallowed host bind-mount path');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-385.2
  it('redacts -e values in defaultExecDocker error messages', async () => {
    const adapter = new DockerEnvironmentAdapter({ dockerBinary: '/nonexistent/docker-bin-for-test' });
    const exec = (adapter as unknown as { defaultExecDocker: (args: string[]) => Promise<string> }).defaultExecDocker.bind(adapter);
    let message = '';
    try {
      await exec(['run', '-e', 'MY_API_KEY=super-secret-value', '--', 'alpine']);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('MY_API_KEY=[REDACTED]');
    expect(message).not.toContain('super-secret-value');
  });

  // case: S-385.2
  it('blocks workspace escapes, arbitrary absolute mounts, and .env.* files in start()', async () => {
    const execDocker = vi.fn(async () => 'ok');
    const adapter = new DockerEnvironmentAdapter({ execDocker });

    for (const badMount of [
      '../sibling-workspace',
      'sub/../../escape',
      '/workspace/../escape',
      '/srv/tenants/other-tenant',
      '/app/.kb/data/state',
      '.env.production',
      '.env.local',
      'configs/.ENV.staging',
    ]) {
      const { environmentId } = await adapter.reserve({ runId: 'escape-mount' });
      await expect(
        adapter.start(environmentId, {
          workspacePath: '/repo',
          executionPolicy: {
            mounts: [{ path: badMount, access: 'read-only' }],
            environment: {},
          },
        }),
      ).rejects.toThrow('Disallowed host bind-mount path');
    }

    expect(execDocker).not.toHaveBeenCalled();
  });

  // case: S-420.2
  it('overlays existing protectedPaths read-only after /workspace root mount and rejects symlink escapes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-protected-'));
    const workspace = join(dir, 'repo');
    const argsLog = join(dir, 'docker-args.json');
    const dockerBinary = join(dir, 'docker');
    try {
      mkdirSync(join(workspace, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(workspace, '.git', 'config'), '[core]\n');
      mkdirSync(join(workspace, '.kb', 'commit'), { recursive: true });
      writeFileSync(
        dockerBinary,
        `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('ready\\n');\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n`,
      );
      chmodSync(dockerBinary, 0o755);

      const execDocker = vi.fn(async ([command]: string[]) => (command === 'ps' ? '' : 'ok'));
      const adapter = new DockerEnvironmentAdapter({ dockerBinary, execDocker });
      const { environmentId } = await adapter.reserve({ runId: 'protected-paths-run' });
      await adapter.start(environmentId, {
        workspacePath: workspace,
        executionPolicy: {
          mounts: [
            { path: '.kb/commit', access: 'read-write' },
            { path: '.', access: 'read-write' },
          ],
          environment: {},
          protectedPaths: ['.git/config', '.git/hooks', '.kb'],
        },
      });
      await adapter.destroy(environmentId);

      const runArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
      const mountValues: string[] = [];
      for (let i = 0; i < runArgs.length; i += 1) {
        if (runArgs[i] === '--mount') {
          mountValues.push(runArgs[i + 1]!);
        }
      }
      const realWs = realpathSync(workspace);
      expect(mountValues).toEqual([
        `type=bind,source=${realWs},target=/workspace`,
        `type=bind,source=${join(realWs, '.kb')},target=/workspace/.kb,readonly`,
        `type=bind,source=${join(realWs, '.git', 'config')},target=/workspace/.git/config,readonly`,
        `type=bind,source=${join(realWs, '.git', 'hooks')},target=/workspace/.git/hooks,readonly`,
        `type=bind,source=${join(realWs, '.kb', 'commit')},target=/workspace/.kb/commit`,
      ]);

      // Symlink escape in protectedPaths must fail closed before spawning Docker.
      const escapedWorkspace = join(dir, 'repo-escape');
      mkdirSync(join(escapedWorkspace, '.git'), { recursive: true });
      symlinkSync('/etc', join(escapedWorkspace, '.git', 'hooks'));
      const escapeRes = await adapter.reserve({ runId: 'protected-escape-run' });
      await expect(
        adapter.start(escapeRes.environmentId, {
          workspacePath: escapedWorkspace,
          executionPolicy: {
            mounts: [{ path: '.', access: 'read-write' }],
            environment: {},
            protectedPaths: ['.git/hooks'],
          },
        }),
      ).rejects.toThrow('Disallowed host bind-mount path');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('fails closed on conflicting duplicate mount targets before spawning Docker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-conflict-'));
    const workspace = join(dir, 'repo');
    const execDocker = vi.fn(async () => 'ok');
    try {
      mkdirSync(join(workspace, 'src'), { recursive: true });
      mkdirSync(join(workspace, '.kb'), { recursive: true });
      const adapter = new DockerEnvironmentAdapter({ execDocker });

      const cases = [
        {
          mounts: [
            { path: 'src', access: 'read-only' as const },
            { path: '/workspace/src', access: 'read-write' as const },
          ],
          protectedPaths: [] as string[],
        },
        {
          mounts: [
            { path: '.', access: 'read-only' as const },
            { path: '/workspace', access: 'read-write' as const },
          ],
          protectedPaths: [] as string[],
        },
        {
          mounts: [
            { path: '.', access: 'read-write' as const },
            { path: '.kb', access: 'read-write' as const },
          ],
          protectedPaths: ['.kb'],
        },
      ];

      for (const executionPolicy of cases) {
        const { environmentId } = await adapter.reserve({ runId: 'conflict-run' });
        await expect(
          adapter.start(environmentId, {
            workspacePath: workspace,
            executionPolicy: { ...executionPolicy, environment: {} },
          }),
        ).rejects.toThrow('Conflicting container mount access');
      }

      expect(execDocker).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('fails closed on broken symlinks in protectedPaths pointing outside workspace before spawning Docker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-broken-symlink-'));
    const workspace = join(dir, 'repo');
    const execDocker = vi.fn(async () => 'ok');
    try {
      mkdirSync(join(workspace, '.git'), { recursive: true });
      symlinkSync(join(dir, 'nonexistent-outside-hooks'), join(workspace, '.git', 'hooks'));
      const adapter = new DockerEnvironmentAdapter({ execDocker });

      const { environmentId } = await adapter.reserve({ runId: 'broken-symlink-run' });
      await expect(
        adapter.start(environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [{ path: '.', access: 'read-write' }],
            environment: {},
            protectedPaths: ['.git/hooks'],
          },
        }),
      ).rejects.toThrow('Disallowed host bind-mount path');

      expect(execDocker).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('forces .git regular file (worktree pointer) to mount readonly unconditionally on writable root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-gitfile-'));
    const workspace = join(dir, 'repo');
    const argsLog = join(dir, 'docker-args.json');
    const dockerBinary = join(dir, 'docker');
    try {
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, '.git'), 'gitdir: /tmp/other-gitdir\n');
      writeFileSync(
        dockerBinary,
        `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('ready\\n');\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n`,
      );
      chmodSync(dockerBinary, 0o755);

      const execDocker = vi.fn(async ([command]: string[]) => (command === 'ps' ? '' : 'ok'));
      const adapter = new DockerEnvironmentAdapter({ dockerBinary, execDocker });
      const { environmentId } = await adapter.reserve({ runId: 'gitfile-run' });
      await adapter.start(environmentId, {
        workspacePath: workspace,
        executionPolicy: {
          mounts: [{ path: '.', access: 'read-write' }],
          environment: {},
        },
      });
      await adapter.destroy(environmentId);

      const runArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
      const mountValues: string[] = [];
      for (let i = 0; i < runArgs.length; i += 1) {
        if (runArgs[i] === '--mount') {
          mountValues.push(runArgs[i + 1]!);
        }
      }
      const realWs = realpathSync(workspace);
      expect(mountValues).toEqual([
        `type=bind,source=${realWs},target=/workspace`,
        `type=bind,source=${join(realWs, '.git')},target=/workspace/.git,readonly`,
      ]);

      // Explicit read-write sub-mount on .git must conflict with forced readonly mount.
      const conflictRes = await adapter.reserve({ runId: 'gitfile-conflict' });
      await expect(
        adapter.start(conflictRes.environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [
              { path: '.', access: 'read-write' },
              { path: '.git', access: 'read-write' },
            ],
            environment: {},
          },
        }),
      ).rejects.toThrow('Conflicting container mount access');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('fails closed when protected .git/hooks is absent inside a writable git directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-missing-hooks-'));
    const workspace = join(dir, 'repo');
    const execDocker = vi.fn(async () => 'ok');
    try {
      mkdirSync(join(workspace, '.git'), { recursive: true });
      writeFileSync(join(workspace, '.git', 'config'), '[core]\n');
      const adapter = new DockerEnvironmentAdapter({ execDocker });

      const { environmentId } = await adapter.reserve({ runId: 'missing-hooks-run' });
      await expect(
        adapter.start(environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [{ path: '.', access: 'read-write' }],
            environment: {},
            protectedPaths: ['.git/config', '.git/hooks'],
          },
        }),
      ).rejects.toThrow('Disallowed container mount: protected path .git/hooks is absent inside writable git directory');

      expect(execDocker).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('fails closed when protected .git or .kb is absent inside a writable workspace root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-missing-root-protected-'));
    const workspace = join(dir, 'repo');
    const execDocker = vi.fn(async () => 'ok');
    try {
      mkdirSync(workspace, { recursive: true });
      const adapter = new DockerEnvironmentAdapter({ execDocker });

      const missingGit = await adapter.reserve({ runId: 'missing-git-run' });
      await expect(
        adapter.start(missingGit.environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [{ path: '.', access: 'read-write' }],
            environment: {},
            protectedPaths: ['.git', '.git/config', '.git/hooks', '.kb'],
          },
        }),
      ).rejects.toThrow('Disallowed container mount: protected path .git is absent inside writable workspace root');

      mkdirSync(join(workspace, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(workspace, '.git', 'config'), '[core]\n');

      const missingKb = await adapter.reserve({ runId: 'missing-kb-run' });
      await expect(
        adapter.start(missingKb.environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [{ path: '.', access: 'read-write' }],
            environment: {},
            protectedPaths: ['.git', '.git/config', '.git/hooks', '.kb'],
          },
        }),
      ).rejects.toThrow('Disallowed container mount: protected path .kb is absent inside writable workspace root');

      expect(execDocker).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('places writable .git sub-mount before readonly .git/config and .git/hooks overlays without writable root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-git-submount-'));
    const workspace = join(dir, 'repo');
    const argsLog = join(dir, 'docker-args.json');
    const dockerBinary = join(dir, 'docker');
    try {
      mkdirSync(join(workspace, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(workspace, '.git', 'config'), '[core]\n');
      writeFileSync(
        dockerBinary,
        `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('ready\\n');\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n`,
      );
      chmodSync(dockerBinary, 0o755);

      const execDocker = vi.fn(async ([command]: string[]) => (command === 'ps' ? '' : 'ok'));
      const adapter = new DockerEnvironmentAdapter({ dockerBinary, execDocker });
      const { environmentId } = await adapter.reserve({ runId: 'git-submount-run' });
      await adapter.start(environmentId, {
        workspacePath: workspace,
        executionPolicy: {
          mounts: [{ path: '.git', access: 'read-write' }],
          environment: {},
          protectedPaths: ['.git/config', '.git/hooks'],
        },
      });
      await adapter.destroy(environmentId);

      const runArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
      const mountValues: string[] = [];
      for (let i = 0; i < runArgs.length; i += 1) {
        if (runArgs[i] === '--mount') {
          mountValues.push(runArgs[i + 1]!);
        }
      }
      const realWs = realpathSync(workspace);
      expect(mountValues).toEqual([
        `type=bind,source=${join(realWs, '.git')},target=/workspace/.git`,
        `type=bind,source=${join(realWs, '.git', 'config')},target=/workspace/.git/config,readonly`,
        `type=bind,source=${join(realWs, '.git', 'hooks')},target=/workspace/.git/hooks,readonly`,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('fails closed when protected .git/hooks is missing under writable .git sub-mount without writable root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-git-submount-missing-hooks-'));
    const workspace = join(dir, 'repo');
    const execDocker = vi.fn(async () => 'ok');
    try {
      mkdirSync(join(workspace, '.git'), { recursive: true });
      writeFileSync(join(workspace, '.git', 'config'), '[core]\n');
      const adapter = new DockerEnvironmentAdapter({ execDocker });

      const { environmentId } = await adapter.reserve({ runId: 'git-submount-missing-hooks' });
      await expect(
        adapter.start(environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [{ path: '.git', access: 'read-write' }],
            environment: {},
            protectedPaths: ['.git/config', '.git/hooks'],
          },
        }),
      ).rejects.toThrow('Disallowed container mount: protected path .git/hooks is absent inside writable git directory');

      expect(execDocker).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('fails closed when .git is absent under writable .git sub-mount without writable root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-git-submount-missing-git-'));
    const workspace = join(dir, 'repo');
    const execDocker = vi.fn(async () => 'ok');
    try {
      mkdirSync(workspace, { recursive: true });
      const adapter = new DockerEnvironmentAdapter({ execDocker });

      const { environmentId } = await adapter.reserve({ runId: 'git-submount-missing-git' });
      await expect(
        adapter.start(environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [{ path: '.git', access: 'read-write' }],
            environment: {},
            protectedPaths: ['.git/config', '.git/hooks'],
          },
        }),
      ).rejects.toThrow('Disallowed container mount: protected path .git is absent inside writable workspace root');

      expect(execDocker).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('fails closed when worktree .git regular file is mounted read-write without writable root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-gitfile-submount-'));
    const workspace = join(dir, 'repo');
    const execDocker = vi.fn(async () => 'ok');
    try {
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, '.git'), 'gitdir: /tmp/other-gitdir\n');
      const adapter = new DockerEnvironmentAdapter({ execDocker });

      const { environmentId } = await adapter.reserve({ runId: 'gitfile-submount-conflict' });
      await expect(
        adapter.start(environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [{ path: '.git', access: 'read-write' }],
            environment: {},
          },
        }),
      ).rejects.toThrow('Conflicting container mount access for target: /workspace/.git');

      expect(execDocker).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-420.2
  it('mounts reserved read-only systemMounts (/kb-runtime, /kb-plugin) and rejects disallowed targets or paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-sysmounts-'));
    const workspace = join(dir, 'repo');
    const runtimeDir = join(dir, 'runtime');
    const pluginDir = join(dir, 'plugin');
    const platformDir = join(dir, 'platform');
    const argsLog = join(dir, 'docker-args.json');
    const dockerBinary = join(dir, 'docker');
    try {
      mkdirSync(workspace, { recursive: true });
      mkdirSync(runtimeDir, { recursive: true });
      mkdirSync(pluginDir, { recursive: true });
      mkdirSync(platformDir, { recursive: true });
      writeFileSync(
        dockerBinary,
        `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('ready\\n');\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n`,
      );
      chmodSync(dockerBinary, 0o755);

      const execDocker = vi.fn(async ([command]: string[]) => (command === 'ps' ? '' : 'ok'));
      const adapter = new DockerEnvironmentAdapter({
        dockerBinary,
        execDocker,
        runtimeCommand: ['node', '/kb-runtime/bootstrap.js'],
      });

      // Reject disallowed target (/workspace or /etc) and sensitive host path
      const badEnv1 = await adapter.reserve({ runId: 'bad-sysmount-target' });
      await expect(
        adapter.start(badEnv1.environmentId, {
          workspacePath: workspace,
          executionPolicy: { mounts: [], environment: {} },
          systemMounts: [{ source: runtimeDir, target: '/workspace/evil' }],
        }),
      ).rejects.toThrow('Disallowed system bind-mount target');

      const badEnv2 = await adapter.reserve({ runId: 'bad-sysmount-sensitive' });
      await expect(
        adapter.start(badEnv2.environmentId, {
          workspacePath: workspace,
          executionPolicy: { mounts: [], environment: {} },
          systemMounts: [{ source: '/etc', target: '/kb-runtime' }],
        }),
      ).rejects.toThrow('Disallowed host bind-mount path');

      // Accept valid canonical directories mounted strictly readonly
      const goodEnv = await adapter.reserve({ runId: 'good-sysmounts' });
      await adapter.start(goodEnv.environmentId, {
        workspacePath: workspace,
        executionPolicy: { mounts: [{ path: '.', access: 'read-only' }], environment: {} },
        systemMounts: [
          { source: runtimeDir, target: '/kb-runtime' },
          { source: pluginDir, target: '/kb-plugin' },
          { source: platformDir, target: '/kb-platform' },
        ],
      });
      await adapter.destroy(goodEnv.environmentId);

      const recordedArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
      const mountArgs = recordedArgs.filter((a) => a.includes('target=/kb-'));
      expect(mountArgs).toHaveLength(3);
      expect(mountArgs[0]).toMatch(/,target=\/kb-runtime,readonly$/);
      expect(mountArgs[1]).toMatch(/,target=\/kb-plugin,readonly$/);
      expect(mountArgs[2]).toMatch(/,target=\/kb-platform,readonly$/);
      expect(recordedArgs.slice(-2)).toEqual(['node', '/kb-runtime/bootstrap.js']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-433.7
  it('rejects writable sub-mounts that alias or overlap protected paths via symlink indirection while keeping legitimate child overlays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docker-alias-protected-'));
    const workspace = join(dir, 'repo');
    const execDocker = vi.fn(async () => 'ok');
    try {
      mkdirSync(join(workspace, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(workspace, '.git', 'config'), '[core]\n');
      mkdirSync(join(workspace, '.kb', 'commit'), { recursive: true });
      symlinkSync(join(workspace, '.git', 'hooks'), join(workspace, 'alias-hooks'));
      symlinkSync(join(workspace, '.git', 'config'), join(workspace, 'alias-config'));
      symlinkSync(join(workspace, '.git'), join(workspace, 'alias-git'));
      symlinkSync(join(workspace, '.kb'), join(workspace, 'alias-kb'));
      symlinkSync(workspace, join(workspace, 'alias-root'));

      const adapter = new DockerEnvironmentAdapter({ execDocker });
      for (const aliasMount of ['alias-hooks', 'alias-config', 'alias-git', 'alias-kb', 'alias-root']) {
        const { environmentId } = await adapter.reserve({ runId: `alias-${aliasMount}` });
        await expect(
          adapter.start(environmentId, {
            workspacePath: workspace,
            executionPolicy: {
              mounts: [
                { path: '.', access: 'read-write' },
                { path: aliasMount, access: 'read-write' },
              ],
              environment: {},
              protectedPaths: ['.git/config', '.git/hooks', '.kb'],
            },
          }),
        ).rejects.toThrow(`Disallowed container mount: writable mount ${aliasMount} aliases protected path`);
      }

      // Writable .kb/commit symlinked into .git/hooks must also be rejected
      rmSync(join(workspace, '.kb', 'commit'), { recursive: true, force: true });
      symlinkSync(join(workspace, '.git', 'hooks'), join(workspace, '.kb', 'commit'));
      const redirectedChild = await adapter.reserve({ runId: 'alias-kb-commit' });
      await expect(
        adapter.start(redirectedChild.environmentId, {
          workspacePath: workspace,
          executionPolicy: {
            mounts: [
              { path: '.', access: 'read-write' },
              { path: '.kb/commit', access: 'read-write' },
            ],
            environment: {},
            protectedPaths: ['.git/config', '.git/hooks', '.kb'],
          },
        }),
      ).rejects.toThrow('Disallowed container mount: writable mount .kb/commit aliases protected path');

      expect(execDocker).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
