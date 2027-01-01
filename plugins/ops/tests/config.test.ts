import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
  useEnv: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: mocks.useConfig,
    useEnv: mocks.useEnv,
  };
});

import {
  assertSafeContainerName,
  assertSafeIdentifier,
  loadOpsConfig,
  redactOpsConfig,
  resolveBucketCredentials,
  resolveHostSsh,
} from '../src/core/config-loader.js';
import { OpsError } from '../src/contracts/errors.js';

describe('@kb-labs/ops config loading', () => {
  beforeEach(() => {
    mocks.useConfig.mockReset();
    mocks.useEnv.mockReset();
  });

  // case: S-379.1
  it('validates config with safe defaults and zero hardcoded targets', async () => {
    mocks.useConfig.mockResolvedValue({
      hosts: [
        {
          id: 'prod',
          ssh: {
            hostEnv: 'KB_OPS_PROD_HOST',
            userEnv: 'KB_OPS_PROD_USER',
            keyPathEnv: 'KB_OPS_PROD_SSH_KEY',
          },
          docker: {
            expected: ['api'],
          },
        },
      ],
      buckets: [
        {
          id: 'backups',
          endpoint: 'https://s3.example.test',
          bucket: 'example-backups',
          accessKeyIdEnv: 'KB_OPS_S3_KEY',
          secretAccessKeyEnv: 'KB_OPS_S3_SECRET',
        },
      ],
      endpoints: [
        {
          id: 'api',
          url: 'https://api.example.test/health',
        },
      ],
    });

    const cfg = await loadOpsConfig();
    expect(cfg.hosts[0]?.ssh.port).toBe(22);
    expect(cfg.hosts[0]?.ssh.connectTimeoutSec).toBe(10);
    expect(cfg.hosts[0]?.ssh.forceCommand).toBe(false);
    expect(cfg.hosts[0]?.docker.discover).toBe(true);
    expect(cfg.hosts[0]?.docker.expected).toEqual(['api']);
    expect(cfg.hosts[0]?.thresholds.diskWarnPct).toBe(80);
    expect(cfg.hosts[0]?.thresholds.backupMaxAgeHours).toBe(26);
    expect(cfg.buckets[0]?.region).toBe('us-east-1');
    expect(cfg.buckets[0]?.warnPct).toBe(70);
    expect(cfg.buckets[0]?.critPct).toBe(85);
    expect(cfg.endpoints[0]?.expectedStatus).toEqual([200]);
    expect(cfg.endpoints[0]?.checkTls).toBe(true);
    expect(cfg.schedule.fastCron).toBe('*/5 * * * *');
    expect(cfg.schedule.slowCron).toBe('*/30 * * * *');
    expect(cfg.schedule.retentionDays).toBe(14);
  });

  // case: S-379.1
  it('queries only the permitted ops config section and never falls back to plugins', async () => {
    mocks.useConfig.mockImplementation(async (section?: string) => {
      if (section === 'plugins') {
        throw new Error("Config section 'plugins' is not permitted; only 'ops' is allowed");
      }
      return undefined;
    });

    await expect(loadOpsConfig()).rejects.toMatchObject({
      code: 'OPS_CONFIG_MISSING',
    });
    expect(mocks.useConfig).toHaveBeenCalledTimes(1);
    expect(mocks.useConfig).toHaveBeenCalledWith('ops');
  });

  // case: S-379.5
  it('loads an empty ops config section cleanly so unknown host selection returns OPS_HOST_NOT_FOUND', async () => {
    mocks.useConfig.mockResolvedValue({ hosts: [], buckets: [], endpoints: [] });
    const cfg = await loadOpsConfig();
    const { selectHosts } = await import('../src/core/config-loader.js');
    expect(() => selectHosts(cfg, 'nonexistent-journey-host')).toThrow(OpsError);
    try {
      selectHosts(cfg, 'nonexistent-journey-host');
    } catch (err) {
      expect(err).toMatchObject({ code: 'OPS_HOST_NOT_FOUND' });
    }
  });

  // case: S-379.1
  it('returns typed OPS_CONFIG_MISSING error when ops config is absent', async () => {
    mocks.useConfig.mockResolvedValue(undefined);
    await expect(loadOpsConfig()).rejects.toMatchObject({
      code: 'OPS_CONFIG_MISSING',
      hint: expect.stringContaining('ops'),
    });
  });

  // case: S-379.1
  it('returns typed OPS_ENV_MISSING error without leaking secret values', async () => {
    mocks.useEnv.mockImplementation((key: string) => {
      if (key === 'KB_OPS_S3_KEY') {
        return 'SECRET_KEY_VALUE_DO_NOT_LEAK';
      }
      return undefined;
    });

    let caught: unknown;
    try {
      resolveBucketCredentials({
        id: 'backups',
        endpoint: 'https://s3.example.test',
        region: 'ru-central1',
        bucket: 'example-backups',
        accessKeyIdEnv: 'KB_OPS_S3_KEY',
        secretAccessKeyEnv: 'KB_OPS_S3_SECRET',
        warnPct: 70,
        critPct: 85,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpsError);
    const opsErr = caught as OpsError;
    expect(opsErr.code).toBe('OPS_ENV_MISSING');
    expect(opsErr.message).toContain('KB_OPS_S3_SECRET');
    expect(opsErr.message).not.toContain('SECRET_KEY_VALUE_DO_NOT_LEAK');
    expect(opsErr.hint).toBeTruthy();
  });

  // case: S-379.1
  it('applies per-command SSH overrides ahead of env and config defaults', () => {
    mocks.useEnv.mockImplementation((key: string) => {
      if (key === 'KB_OPS_HOST') {
        return '10.0.0.10';
      }
      if (key === 'KB_OPS_USER') {
        return 'observer';
      }
      if (key === 'KB_OPS_KEY') {
        return '/home/user/.ssh/default_key';
      }
      return undefined;
    });

    const resolved = resolveHostSsh(
      {
        id: 'prod',
        ssh: {
          hostEnv: 'KB_OPS_HOST',
          userEnv: 'KB_OPS_USER',
          keyPathEnv: 'KB_OPS_KEY',
          port: 2222,
          connectTimeoutSec: 8,
          forceCommand: false,
        },
        docker: { discover: true, expected: [], rootless: [] },
        systemd: [],
        volumes: [],
        thresholds: {
          diskWarnPct: 80,
          diskCritPct: 90,
          memWarnPct: 85,
          memCritPct: 95,
          inodeWarnPct: 85,
          backupMaxAgeHours: 26,
          tlsWarnDays: 14,
          tlsCritDays: 5,
        },
      },
      {
        sshHost: '10.0.0.99',
        sshUser: 'ops-override',
        sshKey: '/tmp/override_key',
      },
    );

    expect(resolved).toEqual({
      host: '10.0.0.99',
      user: 'ops-override',
      keyPath: '/tmp/override_key',
      port: 2222,
      connectTimeoutSec: 8,
      forceCommand: false,
    });
  });

  // case: S-379.1
  it('redacts secret values and keeps only env var names', () => {
    const redacted = redactOpsConfig({
      hosts: [
        {
          id: 'prod',
          ssh: {
            host: '10.0.0.1',
            hostEnv: 'KB_OPS_HOST',
            userEnv: 'KB_OPS_USER',
            keyPathEnv: 'KB_OPS_KEY',
            port: 22,
            connectTimeoutSec: 10,
            forceCommand: false,
          },
          docker: { discover: true, expected: ['api'], rootless: [] },
          systemd: ['docker.service'],
          volumes: [],
          thresholds: {
            diskWarnPct: 80,
            diskCritPct: 90,
            memWarnPct: 85,
            memCritPct: 95,
            inodeWarnPct: 85,
            backupMaxAgeHours: 26,
            tlsWarnDays: 14,
            tlsCritDays: 5,
          },
        },
      ],
      buckets: [
        {
          id: 'backups',
          endpoint: 'https://s3.example.test',
          region: 'ru-central1',
          bucket: 'example-backups',
          accessKeyIdEnv: 'KB_OPS_S3_KEY',
          secretAccessKeyEnv: 'KB_OPS_S3_SECRET',
          warnPct: 70,
          critPct: 85,
        },
      ],
      endpoints: [],
      schedule: { fastCron: '*/5 * * * *', slowCron: '*/30 * * * *', retentionDays: 14 },
    });

    expect(redacted.hosts[0]?.ssh).toEqual({
      hostEnv: 'KB_OPS_HOST',
      userEnv: 'KB_OPS_USER',
      keyPathEnv: 'KB_OPS_KEY',
      port: 22,
      forceCommand: false,
      hasLiteralHost: true,
    });
    expect(redacted.buckets[0]).toMatchObject({
      id: 'backups',
      accessKeyIdEnv: 'KB_OPS_S3_KEY',
      secretAccessKeyEnv: 'KB_OPS_S3_SECRET',
    });
  });

  // case: S-379.6
  it('rejects unsafe container names and shell identifiers', () => {
    expect(() => assertSafeContainerName('kb-gateway-1')).not.toThrow();
    expect(() => assertSafeContainerName('app.service_v2')).not.toThrow();
    expect(() => assertSafeContainerName('../etc/passwd')).toThrow(OpsError);
    expect(() => assertSafeContainerName('api; rm -rf /')).toThrow(OpsError);
    expect(() => assertSafeIdentifier('friend-site', 'user')).not.toThrow();
    expect(() => assertSafeIdentifier('root$(whoami)', 'user')).toThrow(OpsError);
  });

  // case: S-379.1
  it('rejects SSH option injection in host/user overrides and non-HTTP(S) URLs in config', async () => {
    const baseHost = {
      id: 'prod',
      ssh: {
        hostEnv: 'KB_OPS_HOST',
        port: 22,
        connectTimeoutSec: 8,
        forceCommand: false,
      },
      docker: { discover: true, expected: [], rootless: [] },
      systemd: [],
      volumes: [],
      thresholds: {
        diskWarnPct: 80,
        diskCritPct: 90,
        memWarnPct: 85,
        memCritPct: 95,
        inodeWarnPct: 85,
        backupMaxAgeHours: 26,
        tlsWarnDays: 14,
        tlsCritDays: 5,
      },
    };

    expect(() => resolveHostSsh(baseHost, { sshHost: '-oProxyCommand=id' })).toThrow(OpsError);
    expect(() => resolveHostSsh(baseHost, { sshHost: '10.0.0.1', sshUser: '-oProxyCommand=id' })).toThrow(OpsError);

    mocks.useConfig.mockResolvedValue({
      hosts: [],
      buckets: [
        {
          id: 'bad-bucket',
          endpoint: 'file:///etc/passwd',
          bucket: 'test',
          accessKeyIdEnv: 'K',
          secretAccessKeyEnv: 'S',
        },
      ],
      endpoints: [],
    });
    await expect(loadOpsConfig()).rejects.toMatchObject({ code: 'OPS_CONFIG_INVALID' });

    mocks.useConfig.mockResolvedValue({
      hosts: [],
      buckets: [],
      endpoints: [{ id: 'xss', url: 'javascript:alert(1)' }],
    });
    await expect(loadOpsConfig()).rejects.toMatchObject({ code: 'OPS_CONFIG_INVALID' });
  });
});
