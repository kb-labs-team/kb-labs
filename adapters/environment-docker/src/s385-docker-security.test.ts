import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerEnvironmentAdapter } from './index.js';

describe('S-385.2 DockerEnvironmentAdapter hardening', () => {
  // case: S-385.2
  it('applies hardened runtime flags and strips control secrets from forwarded env', async () => {
    const execDocker = vi.fn(async () => 'container-hardened\n');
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

    const runArgs = execDocker.mock.calls[0]?.[0] as string[];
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
      const execDocker = vi.fn(async () => 'container-env\n');
      const adapter = new DockerEnvironmentAdapter({ execDocker });
      await adapter.create({ runId: 'no-raw-env' });
      const runArgs = execDocker.mock.calls[0]?.[0] as string[];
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
    const execDocker = vi.fn(async () => 'container-8b\n');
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

    const runArgs = execDocker.mock.calls[0]?.[0] as string[];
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
    const customArgs = execDocker.mock.calls[1]?.[0] as string[];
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
});
