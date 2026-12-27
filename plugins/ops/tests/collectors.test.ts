import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  useEnv: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useEnv: mocks.useEnv,
  };
});

import type { BucketConfig, EndpointConfig, HostConfig } from '../src/contracts/config.js';
import { collectHostSnapshot, fetchContainerLogs, redactLogSecrets } from '../src/core/ssh-collector.js';
import { collectBucketSample, signS3Request } from '../src/core/s3-collector.js';
import { probeEndpoint } from '../src/core/endpoint-collector.js';
import { PYTHON_RESTIC_ENV_PARSER, REMOTE_COLLECTOR_PY } from '../src/core/remote-script.js';
import { OpsError } from '../src/contracts/errors.js';

const HOST_CFG: HostConfig = {
  id: 'prod',
  label: 'Prod VPS',
  ssh: {
    hostEnv: 'KB_OPS_PROD_HOST',
    userEnv: 'KB_OPS_PROD_USER',
    keyPathEnv: 'KB_OPS_PROD_KEY',
    port: 2222,
    connectTimeoutSec: 8,
    forceCommand: false,
  },
  docker: {
    discover: true,
    expected: ['api', 'missing-svc'],
    rootless: [{ user: 'site-user', expected: ['portfolio'] }],
  },
  systemd: ['nginx.service', 'docker.service'],
  volumes: ['/var/lib/docker/volumes'],
  backup: {
    systemdService: 'backup.service',
    resticEnvFile: '/root/.config/backup/s3.env',
    journalLines: 20,
  },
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

const BUCKET_CFG: BucketConfig = {
  id: 'backups',
  label: 'Backups',
  endpoint: 'https://storage.example.test',
  region: 'ru-central1',
  bucket: 'ops-backup-bucket',
  accessKeyIdEnv: 'KB_OPS_S3_KEY',
  secretAccessKeyEnv: 'KB_OPS_S3_SECRET',
  quotaBytes: 10_000_000_000,
  warnPct: 70,
  critPct: 85,
};

const ENDPOINT_CFG: EndpointConfig = {
  id: 'api',
  label: 'API',
  url: 'https://api.example.test/health',
  expectedStatus: [200],
  timeoutMs: 5000,
  checkTls: true,
  tlsWarnDays: 14,
};

describe('@kb-labs/ops collectors', () => {
  beforeEach(() => {
    mocks.useEnv.mockReset();
    mocks.useEnv.mockImplementation((key: string) => {
      const map: Record<string, string> = {
        KB_OPS_PROD_HOST: '203.0.113.10',
        KB_OPS_PROD_USER: 'observer',
        KB_OPS_PROD_KEY: '/home/dev/.ssh/ops_ed25519',
        KB_OPS_S3_KEY: 'AKIAEXAMPLE',
        KB_OPS_S3_SECRET: 'SECRETEXAMPLE',
      };
      return map[key];
    });
  });

  // case: S-379.2
  it('collects host snapshot in one non-interactive SSH call and synthesizes missing expected containers', async () => {
    const remotePayload = {
      hostname: 'vps-prod-1',
      uptimeSec: 86400,
      cpu: {
        cores: 2,
        load1: 0.45,
        load5: 0.3,
        load15: 0.25,
        userPct: 12.1,
        sysPct: 3.4,
        iowaitPct: 1.2,
        stealPct: 0.5,
        idlePct: 82.8,
      },
      memory: {
        totalBytes: 4_000_000_000,
        availableBytes: 2_000_000_000,
        usedBytes: 2_000_000_000,
        usedPct: 50,
        cachedBytes: 500_000_000,
        swapTotalBytes: 1_000_000_000,
        swapFreeBytes: 900_000_000,
      },
      disk: {
        mount: '/',
        totalBytes: 40_000_000_000,
        usedBytes: 16_000_000_000,
        usedPct: 40,
        inodesTotal: 2_000_000,
        inodesUsed: 200_000,
        inodesPct: 10,
      },
      rebootRequired: false,
      containers: [
        {
          name: 'api',
          runtime: 'root',
          state: 'running',
          status: 'Up 2 days (healthy)',
          health: 'healthy',
          healthLogs: [{ exitCode: 0, output: 'ok', end: '2026-12-20T00:00:00Z' }],
          restartCount: 1,
          oomKilled: false,
          exitCode: 0,
          startedAt: '2026-12-18T00:00:00Z',
          image: 'ghcr.io/example/api:latest',
          imageDigest: 'sha256:abc123',
          cpuPct: 2.5,
          memUsageBytes: 120_000_000,
          memLimitBytes: 512_000_000,
          memPct: 23.4,
          netRxBytes: 1000,
          netTxBytes: 2000,
          pids: 14,
        },
        {
          name: 'portfolio',
          runtime: 'rootless',
          ownerUser: 'site-user',
          state: 'running',
          status: 'Up 5 days',
          health: 'none',
          healthLogs: [],
          restartCount: 0,
          oomKilled: false,
          exitCode: 0,
          image: 'ghcr.io/example/site:latest',
          imageDigest: 'sha256:def456',
          cpuPct: 0.4,
          memUsageBytes: 40_000_000,
          memLimitBytes: 256_000_000,
          memPct: 15.6,
        },
      ],
      dockerDf: {
        imagesBytes: 2_000_000_000,
        containersBytes: 100_000_000,
        volumesBytes: 500_000_000,
        buildCacheBytes: 200_000_000,
        reclaimableBytes: 400_000_000,
      },
      volumes: [{ path: '/var/lib/docker/volumes', bytes: 500_000_000 }],
      topProcesses: [{ name: 'node', cpuPct: 4.1, memPct: 6.2 }],
      systemd: [
        { unit: 'nginx.service', activeState: 'active', subState: 'running' },
        { unit: 'docker.service', activeState: 'active', subState: 'running' },
      ],
      backup: {
        service: 'backup.service',
        activeState: 'inactive',
        subState: 'dead',
        result: 'success',
        lastStartAt: '2026-12-20T00:30:00Z',
        lastExitAt: '2026-12-20T00:32:00Z',
        exitCode: 0,
        journalTail: ['backup completed'],
        resticSnapshots: [{ shortId: 'a1b2c3d4', time: '2026-12-20T00:31:50Z', tags: ['vps'] }],
      },
      certs: [{ name: 'api.example.test', notAfter: '2027-02-01T00:00:00Z', daysRemaining: 43 }],
    };

    const exec = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(remotePayload),
      stderr: '',
      ok: true,
    });

    const snapshot = await collectHostSnapshot(
      { shellExec: exec },
      HOST_CFG,
      { includeRestic: true, now: new Date('2026-12-20T01:00:00Z') },
    );

    expect(exec).toHaveBeenCalledTimes(1);
    const [cmd, args] = exec.mock.calls[0] as [string, string[]];
    expect(cmd).toBe('ssh');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('ConnectTimeout=8');
    expect(args).toContain('-i');
    expect(args).toContain('/home/dev/.ssh/ops_ed25519');
    expect(args).toContain('-p');
    expect(args).toContain('2222');
    expect(args).toContain('--');
    expect(args.indexOf('--')).toBeLessThan(args.indexOf('observer@203.0.113.10'));
    expect(args).toContain('observer@203.0.113.10');

    expect(snapshot.sourceStatus.status).toBe('ok');
    expect(snapshot.containers.map((c) => `${c.name}:${c.state}`)).toEqual([
      'api:running',
      'portfolio:running',
      'missing-svc:missing',
    ]);
    expect(snapshot.backup?.resticSnapshots).toHaveLength(1);
    expect(snapshot.cpu.stealPct).toBe(0.5);
  });

  // case: S-379.9
  it('limits Docker inspect output and refuses arbitrary commands on the snapshot account', async () => {
    expect(REMOTE_COLLECTOR_PY).toContain("'inspect', '--type', 'container', '--format'");
    expect(REMOTE_COLLECTOR_PY).not.toContain('.Config.Env');
    const exec = vi.fn();
    await expect(fetchContainerLogs({ shellExec: exec },
      { ...HOST_CFG, ssh: { ...HOST_CFG.ssh, forceCommand: true } }, { container: 'api' }))
      .rejects.toBeInstanceOf(OpsError);
    expect(exec).not.toHaveBeenCalled();
  });

  it('reads restic environment files in Python as literal assignments without shell or node execution', () => {
    expect(REMOTE_COLLECTOR_PY).toContain('parse_restic_env_file(env_file)');
    expect(REMOTE_COLLECTOR_PY).not.toContain("'node', '-e'");
    expect(REMOTE_COLLECTOR_PY).not.toContain('bash -c');
    expect(REMOTE_COLLECTOR_PY).not.toContain(". \"$1\"");

    const dir = mkdtempSync(join(tmpdir(), 'ops-restic-env-'));
    const envFile = join(dir, 'restic.env');
    const parse = (file: string) => spawnSync('python3', [
      '-c',
      `import json, os, re, stat, sys\n${PYTHON_RESTIC_ENV_PARSER}\nprint(json.dumps(parse_restic_env_file(sys.argv[1])))`,
      file,
    ], { encoding: 'utf8' });
    try {
      expect(parse(envFile).status).toBe(1);
      expect(parse(dir).status).toBe(1);
      writeFileSync(envFile, '# backup\nexport RESTIC_REPOSITORY="/backups/daily=1" # inline comment\nAWS_REGION=ru-central1 # region\n');
      const parsed = parse(envFile);
      expect(parsed.status).toBe(0);
      expect(JSON.parse(parsed.stdout)).toEqual({ RESTIC_REPOSITORY: '/backups/daily=1', AWS_REGION: 'ru-central1' });
      const link = join(dir, 'link');
      symlinkSync(envFile, link);
      expect(parse(link).status).toBe(1);

      for (const invalid of ['BAD-KEY=x', 'PATH=/tmp', 'RESTIC_PASSWORD_COMMAND=id',
        'RESTIC_REPOSITORY=$(id)', 'RESTIC_REPOSITORY=`id`']) {
        writeFileSync(envFile, invalid);
        expect(parse(envFile).status).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-379.9
  it.each([
    ['stale', '2026-12-20T00:50:00Z', [], 'stale'],
    ['partial', '2026-12-20T00:59:00Z', ['disk'], 'disk'],
    ['invalid', 'bad-date', [], 'timestamp'],
  ])('reports %s systemd snapshots', async (_name, collectedAt, collectionErrors, issue) => {
    const exec = vi.fn().mockResolvedValue({
      code: 0, ok: true, stderr: '',
      stdout: JSON.stringify({
        collectedAt, collectionErrors,
        cpu: { cores: 2, load1: 1, load5: 1, load15: 1 },
        memory: { totalBytes: 1000, availableBytes: 500, usedBytes: 500, usedPct: 50 },
        disk: { mount: '/', totalBytes: 1000, usedBytes: 200, usedPct: 20 },
        containers: [], volumes: [], systemd: [],
      }),
    });
    const snapshot = await collectHostSnapshot({ shellExec: exec },
      { ...HOST_CFG, ssh: { ...HOST_CFG.ssh, forceCommand: true } },
      { now: new Date('2026-12-20T01:00:00Z') });
    expect(snapshot.sourceStatus.status).toBe('error');
    expect(snapshot.sourceStatus.error).toContain(issue);
    expect(snapshot.cpu.cores).toBe(2);
    if (issue === 'stale') {expect(snapshot.collectedAt).toBe('2026-12-20T00:50:00Z');}
  });

  // case: S-379.9
  it('accepts fresh systemd snapshots and reports invalid metrics without inventing container failures', async () => {
    const payload = {
      collectedAt: '2026-12-20T00:59:00Z', collectionErrors: [],
      cpu: { cores: 2, load1: 1, load5: 1, load15: 1 },
      memory: { totalBytes: 1000, availableBytes: 500, usedBytes: 500, usedPct: 50 },
      disk: { mount: '/', totalBytes: 1000, usedBytes: 200, usedPct: 20 },
      containers: [], volumes: [], systemd: [],
    };
    const exec = vi.fn().mockImplementation(async () => ({
      code: 0, ok: true, stderr: '', stdout: JSON.stringify(payload),
    }));
    const config = { ...HOST_CFG, ssh: { ...HOST_CFG.ssh, forceCommand: true } };
    const options = { now: new Date('2026-12-20T01:00:00Z') };
    const fresh = await collectHostSnapshot({ shellExec: exec }, config, options);
    expect(fresh.sourceStatus.status).toBe('ok');
    expect(fresh.collectedAt).toBe(payload.collectedAt);
    const invalidPayload = { ...payload, containers: [null] };
    invalidPayload.memory = { ...payload.memory, usedPct: -1 };
    exec.mockResolvedValueOnce({ code: 0, ok: true, stderr: '', stdout: JSON.stringify(invalidPayload) });
    const partial = await collectHostSnapshot({ shellExec: exec }, config, options);
    expect(partial.sourceStatus.error).toContain('Invalid memory');
    expect(partial.sourceStatus.error).toContain('Invalid container');
    expect(partial.collectionPartial).toBe(true);
    expect(partial.containers).toEqual([]);
  });

  // case: S-379.9
  it.each([false, true])('accepts null backup and reports invalid optional snapshot metrics (forceCommand=%s)', async (forceCommand) => {
    const payload = {
      collectedAt: '2026-12-20T00:59:00Z', collectionErrors: [], backup: null,
      cpu: { cores: 2, load1: 1, load5: 1, load15: 1 },
      memory: { totalBytes: 1000, availableBytes: 500, usedBytes: 500, usedPct: 50 },
      disk: { mount: '/', totalBytes: 1000, usedBytes: 200, usedPct: 20 },
      containers: [], volumes: [], systemd: [],
      certs: [{ name: 'example', notAfter: '2027-01-01T00:00:00Z', daysRemaining: 12 }],
      dockerDf: { imagesBytes: 1, containersBytes: 2, volumesBytes: 3, buildCacheBytes: 4, reclaimableBytes: 5 },
      topProcesses: [{ name: 'node', cpuPct: 1, memPct: 2 }],
    };
    const exec = vi.fn().mockImplementation(async () => ({
      code: 0, ok: true, stderr: '', stdout: JSON.stringify(payload),
    }));
    const config = { ...HOST_CFG, ssh: { ...HOST_CFG.ssh, forceCommand } };
    const options = { now: new Date('2026-12-20T01:00:00Z') };
    const good = await collectHostSnapshot({ shellExec: exec }, config, options);
    expect(good.sourceStatus.status).toBe('ok');
    expect(good.backup).toBeUndefined();
    expect(good.certs).toEqual(payload.certs);
    expect(good.dockerDf).toEqual(payload.dockerDf);
    expect(good.topProcesses).toEqual(payload.topProcesses);
    const bad = { ...payload, certs: [null], dockerDf: { imagesBytes: -1 }, topProcesses: [null] };
    exec.mockResolvedValueOnce({ code: 0, ok: true, stderr: '', stdout: JSON.stringify(bad) });
    const partial = await collectHostSnapshot({ shellExec: exec }, config, options);
    for (const key of ['certs', 'dockerDf', 'topProcesses']) {
      expect(partial.sourceStatus.error).toContain(key);
    }
    expect(partial.certs).toEqual([]);
    expect(partial.dockerDf).toBeUndefined();
    expect(partial.topProcesses).toEqual([]);
  });

  // case: S-379.2
  it('omits remote command when forceCommand is true', async () => {
    const exec = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({
        hostname: 'vps-fc',
        uptimeSec: 100,
        cpu: { cores: 1, load1: 0.1, load5: 0.1, load15: 0.1 },
        memory: { totalBytes: 1000, availableBytes: 500, usedBytes: 500, usedPct: 50 },
        disk: { mount: '/', totalBytes: 1000, usedBytes: 200, usedPct: 20 },
        containers: [],
        volumes: [],
        systemd: [],
      }),
      stderr: '',
      ok: true,
    });

    await collectHostSnapshot(
      { shellExec: exec },
      { ...HOST_CFG, ssh: { ...HOST_CFG.ssh, forceCommand: true } },
    );

    const [, args] = exec.mock.calls[0] as [string, string[]];
    expect(args[args.length - 1]).toBe('observer@203.0.113.10');
  });

  // case: S-379.6
  it('rejects unsafe container names and redacts secrets in fetched logs', async () => {
    const exec = vi.fn().mockResolvedValue({
      code: 0,
      stdout: 'ok request\nAuthorization: Bearer super-secret-token\npassword=my-secret-pw\n',
      stderr: '',
      ok: true,
    });

    await expect(
      fetchContainerLogs({ shellExec: exec }, HOST_CFG, { container: 'api;cat /etc/shadow', tail: 50 }),
    ).rejects.toBeInstanceOf(OpsError);

    const res = await fetchContainerLogs({ shellExec: exec }, HOST_CFG, {
      container: 'api',
      tail: 50,
      since: '30m',
      grep: 'Authorization',
    });

    expect(res.lines).toEqual(['Authorization: Bearer [REDACTED]']);
    expect(res.raw).not.toContain('super-secret-token');
    expect(res.raw).not.toContain('my-secret-pw');
    expect(res.raw).toContain('[REDACTED]');
    expect(redactLogSecrets('AWS_SECRET_ACCESS_KEY=abc123def')).toContain('[REDACTED]');
    expect(redactLogSecrets('{"password": "hunter2", "api_key":"sk-1234567890"}')).not.toContain('hunter2');
    expect(redactLogSecrets('{"password": "hunter2", "api_key":"sk-1234567890"}')).not.toContain('sk-1234567890');
    expect(redactLogSecrets('postgres://admin:supersecret@db:5432/app')).toBe('postgres://admin:[REDACTED]@db:5432/app');
    expect(redactLogSecrets('Authorization: Basic dXNlcjpwYXNz')).toBe('Authorization: Basic [REDACTED]');
    expect(redactLogSecrets('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----')).toBe('[REDACTED_PRIVATE_KEY]');
  });

  // case: S-379.2
  it('redacts secrets in persisted healthLogs and backup journalTail during host collection', async () => {
    const exec = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({
        hostname: 'vps-prod-1',
        uptimeSec: 100,
        cpu: { cores: 1, load1: 0.1, load5: 0.1, load15: 0.1 },
        memory: { totalBytes: 1000, availableBytes: 500, usedBytes: 500, usedPct: 50 },
        disk: { mount: '/', totalBytes: 1000, usedBytes: 200, usedPct: 20 },
        containers: [
          {
            name: 'api',
            runtime: 'root',
            state: 'running',
            status: 'Up',
            health: 'unhealthy',
            healthLogs: [{ exitCode: 1, output: 'failed connecting postgres://svc:topsecret@db/app' }],
            restartCount: 0,
            oomKilled: false,
            exitCode: 0,
            image: 'api:1',
          },
        ],
        volumes: [],
        systemd: [],
        backup: {
          service: 'backup.service',
          activeState: 'inactive',
          subState: 'dead',
          result: 'success',
          journalTail: ['error {"token":"very-secret-tok"}'],
          resticSnapshots: [],
        },
      }),
      stderr: '',
      ok: true,
    });

    const snap = await collectHostSnapshot({ shellExec: exec }, HOST_CFG);
    expect(snap.containers[0]?.healthLogs[0]?.output).not.toContain('topsecret');
    expect(snap.containers[0]?.healthLogs[0]?.output).toContain('[REDACTED]');
    expect(snap.backup?.journalTail[0]).not.toContain('very-secret-tok');
    expect(snap.backup?.journalTail[0]).toContain('[REDACTED]');
  });

  // case: S-379.3
  it('encodes SigV4 query spaces as %20 in both wire URL and signature', () => {
    const signed = signS3Request({
      method: 'GET',
      url: 'https://storage.example.test/ops-backup-bucket?key-marker=my%20backup&versions=',
      region: 'ru-central1',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      now: new Date('2026-12-20T01:00:00Z'),
    });
    expect(signed.url).toContain('key-marker=my%20backup');
    expect(signed.url).not.toContain('my+backup');
  });

  // case: S-379.3
  it('signs S3 requests with AWS SigV4 and enumerates versions plus multipart uploads', async () => {
    const signed = signS3Request({
      method: 'GET',
      url: 'https://storage.example.test/ops-backup-bucket?versioning=',
      region: 'ru-central1',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      now: new Date('2026-12-20T01:00:00Z'),
    });
    expect(signed.headers['authorization']).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261220\/ru-central1\/s3\/aws4_request, SignedHeaders=.*Signature=[0-9a-f]{64}$/,
    );

    const fetchMock = vi.fn(async (input: string) => {
      if (input.includes('versioning=')) {
        return new Response('<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>', { status: 200 });
      }
      if (input.includes('versions=')) {
        if (input.includes('key-marker=k1')) {
          return new Response(
            '<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>k2</Key><Size>3000000000</Size></Version></ListVersionsResult>',
            { status: 200 },
          );
        }
        return new Response(
          '<ListVersionsResult><IsTruncated>true</IsTruncated><NextKeyMarker>k1</NextKeyMarker><NextVersionIdMarker>v1</NextVersionIdMarker><Version><Key>k1</Key><Size>4500000000</Size></Version></ListVersionsResult>',
          { status: 200 },
        );
      }
      if (input.includes('uploads=')) {
        return new Response(
          '<ListMultipartUploadsResult><IsTruncated>false</IsTruncated><Upload><Key>part-obj</Key><UploadId>up1</UploadId></Upload></ListMultipartUploadsResult>',
          { status: 200 },
        );
      }
      if (input.includes('uploadId=up1')) {
        return new Response(
          '<ListPartsResult><IsTruncated>false</IsTruncated><Part><Size>500000000</Size></Part></ListPartsResult>',
          { status: 200 },
        );
      }
      return new Response('', { status: 404 });
    });

    const sample = await collectBucketSample(
      { fetch: fetchMock as unknown as typeof fetch },
      BUCKET_CFG,
      new Date('2026-12-20T01:00:00Z'),
    );

    expect(sample.sourceStatus.status).toBe('ok');
    expect(sample.versioning).toBe('Enabled');
    expect(sample.objectCount).toBe(2);
    expect(sample.multipartUploads).toBe(1);
    expect(sample.multipartBytes).toBe(500_000_000);
    expect(sample.usedBytes).toBe(8_000_000_000);
    expect(sample.quotaPct).toBeCloseTo(80, 1);
    expect(sample.thresholdState).toBe('warn');
  });

  // case: S-379.4
  it('probes HTTPS endpoint and preserves HTTP result when TLS inspection fails', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const exec = vi.fn().mockResolvedValue({ code: 1, stdout: '', stderr: 'openssl failed', ok: false });

    const probe = await probeEndpoint(
      { fetch: fetchMock as unknown as typeof fetch, shellExec: exec },
      ENDPOINT_CFG,
      new Date('2026-12-20T01:00:00Z'),
    );

    expect(probe.ok).toBe(true);
    expect(probe.statusCode).toBe(200);
    expect(probe.sourceStatus.status).toBe('ok');
    expect(probe.tlsError).toBeTruthy();
  });

  // case: S-379.4
  it('reports SSH failure in sourceStatus without throwing', async () => {
    const exec = vi.fn().mockResolvedValue({
      code: 255,
      stdout: '',
      stderr: 'Connection timed out during banner exchange',
      ok: false,
    });

    const snapshot = await collectHostSnapshot({ shellExec: exec }, HOST_CFG);
    expect(snapshot.sourceStatus.status).toBe('error');
    expect(snapshot.sourceStatus.error).toContain('timed out');
    expect(snapshot.containers).toEqual([]);
  });
});
