import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SnapshotManifest } from '../workspace-snapshot.js';
import {
  collectNodeHardwarePassport,
  enrollNodeFromEnv,
  PullLeaseWorker,
  type ClaimedLeaseTask,
} from '../index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('S-421 / S-422 kb-node enrollment, hardware passport, and pull-lease worker', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'kb-node-test-'));
    tempDirs.push(dir);
    return dir;
  }

  // case: S-421.1
  it('collects a validated hardware passport with safe statfs fallback and overrides', () => {
    const passport = collectNodeHardwarePassport({
      gpu: { vendor: 'nvidia', model: 'L40S', vramMb: 49152, count: 1 },
      statfs: () => {
        throw new Error('statfs unsupported');
      },
    });

    expect(passport.cpuCores).toBeGreaterThanOrEqual(1);
    expect(passport.memoryMb).toBeGreaterThanOrEqual(1);
    expect(passport.diskGb).toBeGreaterThanOrEqual(1);
    expect(passport.runtimes).toEqual(['docker']);
    expect(passport.arch).toBeTruthy();
    expect(passport.os).toBeTruthy();
    expect(passport.gpu).toEqual({ vendor: 'nvidia', model: 'L40S', vramMb: 49152, count: 1 });

    const overridden = collectNodeHardwarePassport({
      cpuCores: 8,
      memoryMb: 16384,
      diskGb: 250,
      runtimes: ['docker', 'firecracker'],
      arch: 'arm64',
      os: 'linux',
    });
    expect(overridden).toEqual({
      cpuCores: 8,
      memoryMb: 16384,
      diskGb: 250,
      runtimes: ['docker', 'firecracker'],
      arch: 'arm64',
      os: 'linux',
    });
  });

  // case: S-421.1
  it('enrolls from KB_ENROLL_TOKEN, sends hardware passport, and persists credentials atomically with 0o600', async () => {
    const dir = await makeTempDir();
    const credentialsPath = join(dir, 'node-credentials.json');
    const token = 'kbl_enroll_secret_value_12345';

    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      const headers = new Headers(init?.headers);
      capturedAuth = headers.get('authorization') ?? '';
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return jsonResponse(
        {
          data: {
            hostId: 'host-gpu-1',
            machineToken: 'kbl_machine_abc',
            status: 'offline',
          },
        },
        201,
      );
    });

    const result = await enrollNodeFromEnv({
      gatewayUrl: 'https://gateway.example.com/',
      namespaceId: 'ns-dist',
      name: 'gpu-node-1',
      credentialsPath,
      capabilities: ['execution', 'filesystem'],
      workspacePaths: ['/srv/workspaces'],
      hardwareOverrides: {
        cpuCores: 16,
        memoryMb: 65536,
        diskGb: 512,
        gpu: { vendor: 'nvidia', model: 'L40S', vramMb: 49152, count: 1 },
        runtimes: ['docker'],
        arch: 'x64',
        os: 'linux',
      },
      env: { KB_ENROLL_TOKEN: token },
      fetchImpl,
    });

    expect(capturedUrl).toBe('https://gateway.example.com/hosts/register');
    expect(capturedAuth).toBe(`Bearer ${token}`);
    expect(capturedBody.namespaceId).toBe('ns-dist');
    expect(capturedBody.name).toBe('gpu-node-1');
    expect(capturedBody.hardware).toEqual({
      cpuCores: 16,
      memoryMb: 65536,
      diskGb: 512,
      gpu: { vendor: 'nvidia', model: 'L40S', vramMb: 49152, count: 1 },
      runtimes: ['docker'],
      arch: 'x64',
      os: 'linux',
    });

    expect(result.hostId).toBe('host-gpu-1');
    expect(result.machineToken).toBe('kbl_machine_abc');

    const fileStat = await stat(credentialsPath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const saved = JSON.parse(await readFile(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect(saved.hostId).toBe('host-gpu-1');
    expect(saved.machineToken).toBe('kbl_machine_abc');
    expect(saved.gatewayUrl).toBe('https://gateway.example.com');

    // No leftover temp files
    const entries = await readdir(dir);
    expect(entries).toEqual(['node-credentials.json']);
  });

  // case: S-421.1
  it('fails closed on missing/wrong-prefix token, insecure remote URL, and redacts tokens from errors', async () => {
    const dir = await makeTempDir();
    const credentialsPath = join(dir, 'node-credentials.json');
    const fetchImpl = vi.fn<typeof fetch>();

    // Missing token
    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'https://gateway.example.com',
        namespaceId: 'ns-dist',
        credentialsPath,
        env: {},
        fetchImpl,
      }),
    ).rejects.toThrow(/KB_ENROLL_TOKEN/i);

    // Wrong prefix (never leak raw value)
    const badToken = 'not_a_valid_prefix_SECRET999';
    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'https://gateway.example.com',
        namespaceId: 'ns-dist',
        credentialsPath,
        env: { KB_ENROLL_TOKEN: badToken },
        fetchImpl,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes('kbl_enroll_') && !msg.includes(badToken);
    });

    // Insecure remote HTTP URL rejected (and localhost spoofing rejected)
    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'http://gateway.example.com',
        namespaceId: 'ns-dist',
        credentialsPath,
        env: { KB_ENROLL_TOKEN: ['kbl_enroll', 'valid_123'].join('_') },
        fetchImpl,
      }),
    ).rejects.toThrow(/HTTPS/i);

    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'http://localhost.evil.example',
        namespaceId: 'ns-dist',
        credentialsPath,
        env: { KB_ENROLL_TOKEN: ['kbl_enroll', 'valid_123'].join('_') },
        fetchImpl,
      }),
    ).rejects.toThrow(/HTTPS/i);

    expect(fetchImpl).not.toHaveBeenCalled();

    // Token echoed by HTTP error or network throw must be redacted
    const secretToken = 'kbl_enroll_supersecret_xyz';
    const echoingFetch = vi.fn<typeof fetch>(async () =>
      new Response(`invalid token ${secretToken}`, { status: 401 }),
    );
    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'http://127.0.0.1:4000',
        namespaceId: 'ns-dist',
        credentialsPath,
        env: { KB_ENROLL_TOKEN: secretToken },
        fetchImpl: echoingFetch,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes('401') && msg.includes('[REDACTED]') && !msg.includes(secretToken);
    });
  });

  // case: S-421.2
  it('claims a lease, executes it, commits result with epoch/snapshot metadata, and handles 409 fencing without retrying', async () => {
    const calls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const lease: ClaimedLeaseTask = {
      leaseId: 'lease-1',
      taskId: 'task-ml-1',
      epoch: 3,
      projectId: 'proj-ml',
      pluginId: '@kb-labs/ml',
      handlerRef: 'train.js',
    };

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization') ?? '';
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, auth, body });

      if (url.endsWith('/leases/claim')) {
        return jsonResponse({ data: { lease } });
      }
      if (url.endsWith('/leases/lease-1/complete')) {
        return jsonResponse({ data: { status: 'completed' } });
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    });

    const worker = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      executeTask: async (claimed) => {
        expect(claimed.taskId).toBe('task-ml-1');
        return {
          result: { accuracy: 0.99 },
          s3SnapshotKey: 's3://kb-snapshots/proj-ml/rev-5.tar.zst',
          workspaceRevision: 'rev-5',
        };
      },
      fetchImpl,
    });

    const outcome = await worker.pollOnce();
    expect(outcome).toEqual({
      status: 'completed',
      taskId: 'task-ml-1',
      leaseId: 'lease-1',
      epoch: 3,
      result: { accuracy: 0.99 },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      url: 'https://gateway.example.com/hosts/host-ml-1/leases/claim',
      auth: 'Bearer kbl_machine_ml',
      body: {},
    });
    expect(calls[1]).toEqual({
      url: 'https://gateway.example.com/hosts/host-ml-1/leases/lease-1/complete',
      auth: 'Bearer kbl_machine_ml',
      body: {
        epoch: 3,
        projectId: 'proj-ml',
        result: { accuracy: 0.99 },
        s3SnapshotKey: 's3://kb-snapshots/proj-ml/rev-5.tar.zst',
        workspaceRevision: 'rev-5',
      },
    });

    // Stale epoch 409 fencing must NOT retry
    let completeAttempts = 0;
    const fencedFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        return jsonResponse({ data: { lease: { ...lease, leaseId: 'lease-stale', epoch: 2 } } });
      }
      completeAttempts++;
      return jsonResponse({ error: { code: 'KB_CONFIG_CONFLICT', message: 'Stale lease epoch' } }, 409);
    });

    const fencedWorker = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      executeTask: async () => ({ result: { stale: true } }),
      fetchImpl: fencedFetch,
    });

    const fencedOutcome = await fencedWorker.pollOnce();
    expect(fencedOutcome).toEqual({
      status: 'fenced',
      taskId: 'task-ml-1',
      leaseId: 'lease-stale',
      epoch: 2,
    });
    expect(completeAttempts).toBe(1);
  });

  // case: S-421.3
  it('stops claiming new leases immediately when draining while finishing the active task', async () => {
    let claimCount = 0;
    let completeCount = 0;
    let releaseTask: (() => void) | null = null;
    const taskStarted = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });

    let finishTask!: () => void;
    const taskGate = new Promise<void>((resolve) => {
      finishTask = resolve;
    });

    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        claimCount++;
        return jsonResponse({
          data: {
            lease: {
              leaseId: 'lease-active',
              taskId: 'task-active',
              epoch: 4,
              projectId: 'proj-drain',
            },
          },
        });
      }
      completeCount++;
      return jsonResponse({ data: { status: 'completed' } });
    });

    const worker = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-drain-1',
      getMachineToken: () => 'kbl_machine_drain',
      executeTask: async () => {
        releaseTask?.();
        await taskGate;
        return {
          result: { flushed: true },
          s3SnapshotKey: 's3://kb-snapshots/proj/rev-final.tar.zst',
          workspaceRevision: 'rev-final',
        };
      },
      fetchImpl,
    });

    expect(worker.isDraining()).toBe(false);

    const activePoll = worker.pollOnce();
    await taskStarted;

    // Trigger drain while active task is running
    worker.startDraining();
    expect(worker.isDraining()).toBe(true);

    // Concurrent poll must immediately refuse to claim new work
    const drainedPoll = await worker.pollOnce();
    expect(drainedPoll).toEqual({ status: 'draining' });
    expect(claimCount).toBe(1);

    // Active task finishes and commits cleanly
    finishTask();
    const activeOutcome = await activePoll;
    expect(activeOutcome).toEqual({
      status: 'completed',
      taskId: 'task-active',
      leaseId: 'lease-active',
      epoch: 4,
      result: { flushed: true },
    });
    expect(completeCount).toBe(1);
  });

  // case: S-422.2
  it('claims a queued task once the assigned node comes online and executes it without duplication', async () => {
    const queue: ClaimedLeaseTask[] = [];
    const executedTaskIds: string[] = [];

    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        const next = queue.shift() ?? null;
        return jsonResponse({ data: { lease: next } });
      }
      return jsonResponse({ data: { status: 'completed' } });
    });

    const worker = new PullLeaseWorker({
      gatewayUrl: 'http://localhost:4000',
      hostId: 'host-offline-1',
      getMachineToken: () => 'kbl_machine_q',
      executeTask: async (task) => {
        executedTaskIds.push(task.taskId);
        return { result: { done: true } };
      },
      fetchImpl,
    });

    // Empty queue initially
    expect(await worker.pollOnce()).toEqual({ status: 'idle' });

    // Queued workflow task becomes available when node comes online
    queue.push({
      leaseId: 'lease-q-1',
      taskId: 'task-q-1',
      epoch: 1,
      projectId: 'proj-q',
      stickyInteractive: false,
    });

    const completed = await worker.pollOnce();
    expect(completed.status).toBe('completed');
    if (completed.status === 'completed') {
      expect(completed.taskId).toBe('task-q-1');
    }

    // Subsequent poll sees idle — no duplicate execution
    expect(await worker.pollOnce()).toEqual({ status: 'idle' });
    expect(executedTaskIds).toEqual(['task-q-1']);
  });

  // case: S-421.1
  it('enroll CLI rejects --token flags with KB_ENROLL_TOKEN guidance and prints a secret-free summary', async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, 'agent.json');
    const mod = await import('../enroll-cli.js');
    const stdout: string[] = [];
    const stderr: string[] = [];

    const badExit = await mod.runEnrollCommand(
      ['--gateway-url', 'https://gateway.example.com', '--namespace', 'ns-dist', '--token', 'kbl_enroll_LEAK_ME'],
      {
        env: { KB_ENROLL_TOKEN: 'kbl_enroll_LEAK_ME' },
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    );
    expect(badExit).toBe(1);
    expect(stdout).toHaveLength(0);
    const errText = stderr.join('\n');
    expect(errText).toContain('export KB_ENROLL_TOKEN=');
    expect(errText).not.toContain('kbl_enroll_LEAK_ME');

    const eqExit = await mod.runEnrollCommand(
      ['--gateway-url', 'https://gateway.example.com', '--namespace', 'ns-dist', '--token=kbl_enroll_LEAK_EQ'],
      {
        env: { KB_ENROLL_TOKEN: 'kbl_enroll_LEAK_EQ' },
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    );
    expect(eqExit).toBe(1);
    expect(stderr.join('\n')).not.toContain('kbl_enroll_LEAK_EQ');

    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        {
          data: {
            hostId: 'host-cli-1',
            machineToken: 'kbl_machine_NEVER_PRINT',
            status: 'offline',
          },
        },
        201,
      ),
    );
    stdout.length = 0;
    stderr.length = 0;
    const okExit = await mod.runEnrollCommand(
      [
        '--gateway-url',
        'https://gateway.example.com',
        '--namespace',
        'ns-dist',
        '--name',
        'cli-node-1',
        '--workspace',
        dir,
        '--config',
        configPath,
      ],
      {
        env: { KB_ENROLL_TOKEN: 'kbl_enroll_secret_cli_123' },
        fetchImpl,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    );
    expect(okExit).toBe(0);
    expect(stderr).toHaveLength(0);
    const output = stdout.join('\n');
    expect(output).not.toContain('kbl_machine_NEVER_PRINT');
    expect(output).not.toContain('kbl_enroll_secret_cli_123');
    const summary = JSON.parse(output) as Record<string, unknown>;
    expect(summary.hostId).toBe('host-cli-1');
    expect(summary.namespaceId).toBe('ns-dist');
    expect(summary.machineToken).toBeUndefined();
  });

  // case: S-421.1
  it('allows container execution mode in config and refuses in-process execution on cloud hosts', async () => {
    const { AgentConfigSchema } = await import('@kb-labs/host-agent-contracts');
    const { GatewayClient, GatewayTransport } = await import('@kb-labs/host-agent-core');
    const { ExecutionHandler } = await import('../handlers/execution-handler.js');

    const parsed = AgentConfigSchema.parse({
      clientId: 'cid',
      clientSecret: 'csec',
      hostId: 'host-cloud-1',
      gatewayUrl: 'https://gateway.example.com',
      hostType: 'cloud',
      workspacePaths: ['/srv/ws'],
      execution: { mode: 'container' },
    });
    expect(parsed.execution.mode).toBe('container');

    const gatewayTransport = new GatewayTransport(
      new GatewayClient({
        gatewayUrl: 'https://gateway.example.com',
        agentVersion: '0.1.0',
        getAccessToken: () => 'test-token',
      }),
      { namespaceId: 'ns-dist', hostId: 'host-cloud-1' },
    );

      expect(
      () =>
        new ExecutionHandler({
          gatewayTransport,
          allowedPaths: ['/srv/ws'],
          executionMode: 'in-process',
          hostType: 'cloud',
          timeoutMs: 5_000,
        }),
    ).toThrow(/cloud/i);

    const wsDir = await makeTempDir();
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { createExtensionStore, PnpmInstaller, resolveEntryDir } = await import('@kb-labs/core-extension-store');
    const { generateKeyPairSync } = await import('node:crypto');
    const { readFileSync } = await import('node:fs');
    const { createRequire } = await import('node:module');
    const {
      computeRuntimeBootstrapIntegrity,
      computeStorePluginRuntimeIntegrity,
      signMarketplaceLockEntry,
      signPluginRuntimeProvenance,
      signRunnerProvenance,
    } = await import('../provenance.js');
    const storeRoot = join(wsDir, 'ext-store');
    const pkgSrc = join(wsDir, 'demo-plugin-src');
    const projectWsDir = join(wsDir, 'project-ws');
    await mkdir(projectWsDir, { recursive: true });
    await mkdir(join(pkgSrc, 'dist'), { recursive: true });
    await writeFile(
      join(pkgSrc, 'package.json'),
      JSON.stringify({ name: '@kb-labs/demo', version: '1.0.0' }),
      'utf-8',
    );
    await writeFile(
      join(pkgSrc, 'dist', 'manifest.json'),
      JSON.stringify({ schema: 'kb.plugin/3', id: '@kb-labs/demo', version: '1.0.0' }),
      'utf-8',
    );
    await writeFile(join(pkgSrc, 'dist', 'run.js'), 'export default async () => ({});\n', 'utf-8');
    const store = createExtensionStore({ root: storeRoot, installer: new PnpmInstaller() });
    const installed = await store.resolve({
      name: '@kb-labs/demo',
      version: '1.0.0',
      kind: 'plugin',
      spec: `file:${pkgSrc}`,
    });
    const keys = generateKeyPairSync('ed25519');
    const pubPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pinnedImage = `ghcr.io/kb-labs/runtime@sha256:${'c'.repeat(64)}`;
    const bootstrapIntegrity = computeRuntimeBootstrapIntegrity(
      readFileSync(createRequire(import.meta.url).resolve('@kb-labs/plugin-runtime/sandbox/bootstrap')),
      readFileSync(createRequire(import.meta.url).resolve('@kb-labs/plugin-runtime/sandbox/esm-loader-hooks')),
    );
    const exactEntryRoot = resolveEntryDir(store.root, '@kb-labs/demo', '1.0.0');
    const treeIntegrity = await computeStorePluginRuntimeIntegrity({
      exactEntryRoot,
      pluginRoot: installed.packageRoot,
      pluginId: '@kb-labs/demo',
    });
    const artifactSha256 = installed.entry.artifactSha256 ?? 'a'.repeat(64);
    const lockPath = join(storeRoot, 'marketplace.lock');
    await writeFile(
      lockPath,
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/demo': {
            version: '1.0.0',
            integrity: installed.entry.integrity,
            artifactSha256,
            package: '@kb-labs/demo',
            enabled: true,
            source: 'marketplace',
            marketplaceSource: 'registry',
            marketplaceSignatureSubject: '@kb-labs/demo',
            signatureStatus: 'verified',
            signature: {
              algorithm: 'ed25519',
              value: signMarketplaceLockEntry(
                { integrity: installed.entry.integrity, signatureSubject: '@kb-labs/demo', version: '1.0.0' },
                privPem,
              ),
              signer: 'test',
              signedAt: new Date(0).toISOString(),
              verifiedChecks: ['integrity'],
            },
          },
        },
      }),
    );

    const containerHandler = new ExecutionHandler({
      gatewayTransport,
      allowedPaths: [wsDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      containerImage: pinnedImage,
      runtimeBootstrapIntegrity: bootstrapIntegrity,
      trustedPublicKeyPem: pubPem,
      runtimeProvenanceSignature: signRunnerProvenance(
        { containerImage: pinnedImage, runtimeBootstrapIntegrity: bootstrapIntegrity, platformIntegrity: null },
        privPem,
      ),
      marketplaceLockPath: lockPath,
      extensionStoreRoot: storeRoot,
      approvedPluginPins: [
        {
          package: '@kb-labs/demo',
          version: '1.0.0',
          integrity: installed.entry.integrity,
          treeIntegrity,
          signature: signPluginRuntimeProvenance(
            {
              package: '@kb-labs/demo',
              version: '1.0.0',
              integrity: installed.entry.integrity,
              artifactSha256,
              treeIntegrity,
            },
            privPem,
          ),
        },
      ],
      environmentProvider: {
        async create() {
          throw new Error('unsupported');
        },
        async getStatus() {
          return {
            environmentId: 'env-unsupported',
            status: 'terminated',
            updatedAt: new Date().toISOString(),
          };
        },
        async destroy() {},
        getExecutionStream() {
          throw new Error('unsupported');
        },
      },
    });
    try {
      await expect(
        containerHandler.handle({
          type: 'call',
          requestId: 'req-1',
          adapter: 'execution',
          method: 'execute',
          args: [
            {
              executionId: 'exec-c-1',
              pluginId: '@kb-labs/demo',
              handlerRef: 'dist/run.js',
              workspaceDir: projectWsDir,
              input: {},
              descriptor: {
                hostType: 'cli',
                hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
                permissions: {},
                pluginId: '@kb-labs/demo',
                pluginVersion: '1.0.0',
                requestId: 'req-1',
                executionId: 'exec-c-1',
                tenantId: 'ns-dist',
                mode: 'secured',
                userId: 'u1',
              },
            },
          ],
        }),
      ).rejects.toThrow(/container/i);
    } finally {
      containerHandler.stop();
    }
  }, 60_000);

  // case: S-421.1
  it('persists an enrolled config file that passes AgentConfigSchema.safeParse directly and respects host-type/execution-mode flags', async () => {
    const { AgentConfigSchema } = await import('@kb-labs/host-agent-contracts');
    const mod = await import('../enroll-cli.js');
    const dir = await makeTempDir();
    const configPath = join(dir, 'agent.json');

    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        {
          data: {
            hostId: 'host-schema-1',
            machineToken: 'kbl_machine_schema_tok',
            status: 'offline',
          },
        },
        201,
      ),
    );

    await enrollNodeFromEnv({
      gatewayUrl: 'https://gateway.example.com',
      namespaceId: 'ns-dist',
      credentialsPath: configPath,
      env: { KB_ENROLL_TOKEN: 'kbl_enroll_schema_123' },
      fetchImpl,
    });

    const savedDefault = JSON.parse(await readFile(configPath, 'utf-8')) as unknown;
    const defaultParsed = AgentConfigSchema.safeParse(savedDefault);
    expect(defaultParsed.success).toBe(true);
    if (defaultParsed.success) {
      expect(defaultParsed.data.machineToken).toBe('kbl_machine_schema_tok');
      expect(defaultParsed.data.hostType).toBe('cloud');
      expect(defaultParsed.data.execution.mode).toBe('container');
      expect(defaultParsed.data.workspacePaths.length).toBeGreaterThanOrEqual(1);
    }

    // Cloud nodes must reject subprocess and in-process execution modes
    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'https://gateway.example.com',
        namespaceId: 'ns-dist',
        hostType: 'cloud',
        executionMode: 'subprocess',
        credentialsPath: join(dir, 'agent-bad-sub.json'),
        env: { KB_ENROLL_TOKEN: ['kbl_enroll', 'bad_sub_123'].join('_') },
        fetchImpl,
      }),
    ).rejects.toThrow('Cloud execution nodes require --execution-mode container for OS-level isolation');

    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'https://gateway.example.com',
        namespaceId: 'ns-dist',
        hostType: 'cloud',
        executionMode: 'in-process',
        credentialsPath: join(dir, 'agent-bad-inproc.json'),
        env: { KB_ENROLL_TOKEN: 'kbl_enroll_bad_inproc_123' },
        fetchImpl,
      }),
    ).rejects.toThrow('Cloud execution nodes require --execution-mode container for OS-level isolation');

    const badCliExit = await mod.runEnrollCommand(
      [
        '--gateway-url',
        'https://gateway.example.com',
        '--namespace',
        'ns-dist',
        '--host-type',
        'cloud',
        '--execution-mode',
        'subprocess',
        '--config',
        join(dir, 'agent-bad-cli.json'),
      ],
      {
        env: { KB_ENROLL_TOKEN: 'kbl_enroll_bad_cli_123' },
        fetchImpl,
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    expect(badCliExit).toBe(1);

    // Local nodes continue allowing in-process / subprocess / container
    const localConfigPath = join(dir, 'agent-local.json');
    const localExit = await mod.runEnrollCommand(
      [
        '--gateway-url',
        'https://gateway.example.com',
        '--namespace',
        'ns-dist',
        '--host-type',
        'local',
        '--execution-mode',
        'in-process',
        '--workspace',
        dir,
        '--config',
        localConfigPath,
      ],
      {
        env: { KB_ENROLL_TOKEN: 'kbl_enroll_local_123' },
        fetchImpl,
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    expect(localExit).toBe(0);
    const savedLocal = JSON.parse(await readFile(localConfigPath, 'utf-8')) as unknown;
    const localParsed = AgentConfigSchema.safeParse(savedLocal);
    expect(localParsed.success).toBe(true);
    if (localParsed.success) {
      expect(localParsed.data.hostType).toBe('local');
      expect(localParsed.data.execution.mode).toBe('in-process');
    }

    const cliConfigPath = join(dir, 'agent-cli.json');
    const exitCode = await mod.runEnrollCommand(
      [
        '--gateway-url',
        'https://gateway.example.com',
        '--namespace',
        'ns-dist',
        '--host-type',
        'cloud',
        '--execution-mode',
        'container',
        '--workspace',
        dir,
        '--config',
        cliConfigPath,
      ],
      {
        env: { KB_ENROLL_TOKEN: 'kbl_enroll_schema_456' },
        fetchImpl,
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    expect(exitCode).toBe(0);
    const savedCli = JSON.parse(await readFile(cliConfigPath, 'utf-8')) as unknown;
    const cliParsed = AgentConfigSchema.safeParse(savedCli);
    expect(cliParsed.success).toBe(true);
    if (cliParsed.success) {
      expect(cliParsed.data.hostType).toBe('cloud');
      expect(cliParsed.data.execution.mode).toBe('container');
      expect(cliParsed.data.workspacePaths).toEqual([dir]);
    }
  });

  // case: S-421.2
  it('fails closed in PullLeaseWorker before calling executeTask or /complete when claimed lease is missing projectId', async () => {
    const completeSpy = vi.fn();
    const executeSpy = vi.fn(async () => ({ result: { ok: true } }));
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        return jsonResponse({
          data: {
            lease: {
              leaseId: 'lease-no-proj',
              taskId: 'task-no-proj',
              epoch: 1,
            },
          },
        });
      }
      completeSpy(url);
      return jsonResponse({ data: { status: 'completed' } });
    });

    const worker = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      executeTask: executeSpy,
      fetchImpl,
    });

    await expect(worker.pollOnce()).rejects.toThrow(/missing required projectId/i);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(completeSpy).not.toHaveBeenCalled();
  });

  // case: S-421.2
  it('renews active leases periodically while a task is running and aborts/fences on 409 renewal response', async () => {
    const renewCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let completeCount = 0;

    // 1. Happy path: renewals succeed during a long task, then /complete succeeds.
    const renewOkFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        return jsonResponse({
          data: {
            lease: {
              leaseId: 'lease-long',
              taskId: 'task-long',
              epoch: 5,
              projectId: 'proj-long',
            },
          },
        });
      }
      if (url.endsWith('/leases/lease-long/renew')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        renewCalls.push({ url, body });
        return jsonResponse({ data: { status: 'renewed' } });
      }
      if (url.endsWith('/leases/lease-long/complete')) {
        completeCount++;
        return jsonResponse({ data: { status: 'completed' } });
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    });

    const worker = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      renewIntervalMs: 20,
      executeTask: async (_task, signal) => {
        expect(signal).toBeInstanceOf(AbortSignal);
        await new Promise<void>((resolve) => { setTimeout(resolve, 75); });
        expect(signal?.aborted).toBe(false);
        return { result: { ok: true } };
      },
      fetchImpl: renewOkFetch,
    });

    const outcome = await worker.pollOnce();
    expect(outcome.status).toBe('completed');
    expect(renewCalls.length).toBeGreaterThanOrEqual(1);
    expect(renewCalls[0]).toEqual({
      url: 'https://gateway.example.com/hosts/host-ml-1/leases/lease-long/renew',
      body: { epoch: 5, projectId: 'proj-long' },
    });
    expect(completeCount).toBe(1);

    // 2. Fencing path: /renew returns 409 -> signal aborted, fenced outcome returned, /complete NOT called.
    let fencedCompleteCount = 0;
    let observedAbort = false;
    const renewConflictFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        return jsonResponse({
          data: {
            lease: {
              leaseId: 'lease-fenced',
              taskId: 'task-fenced',
              epoch: 6,
              projectId: 'proj-fenced',
            },
          },
        });
      }
      if (url.endsWith('/leases/lease-fenced/renew')) {
        return jsonResponse({ error: { code: 'KB_CONFIG_CONFLICT', message: 'Stale lease' } }, 409);
      }
      fencedCompleteCount++;
      return jsonResponse({ data: { status: 'completed' } });
    });

    const fencedWorker = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      renewIntervalMs: 15,
      executeTask: async (_task, signal) => {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 200);
          signal?.addEventListener(
            'abort',
            () => {
              observedAbort = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return { result: { stale: true } };
      },
      fetchImpl: renewConflictFetch,
    });

    const fencedOutcome = await fencedWorker.pollOnce();
    expect(observedAbort).toBe(true);
    expect(fencedOutcome).toEqual({
      status: 'fenced',
      taskId: 'task-fenced',
      leaseId: 'lease-fenced',
      epoch: 6,
    });
    expect(fencedCompleteCount).toBe(0);
  });

  // case: S-421.2
  it('persists and materializes workspace snapshots deterministically while excluding .kb and rejecting traversal keys', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const {
      computeWorkspaceRevision,
      persistWorkspaceSnapshot,
      materializeWorkspaceSnapshot,
    } = await import('../workspace-snapshot.js');

    const root = await makeTempDir();
    const srcDir = join(root, 'src-ws');
    const dstDir = join(root, 'dst-ws');
    const storeDir = join(root, 'snapshots');

    await mkdir(join(srcDir, 'nested'), { recursive: true });
    await mkdir(join(srcDir, '.git'), { recursive: true });
    await mkdir(join(srcDir, '.kb'), { recursive: true });
    await mkdir(join(srcDir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(srcDir, 'index.ts'), 'export const answer = 42;\n', 'utf-8');
    await writeFile(join(srcDir, 'nested', 'data.json'), '{"ok":true}\n', 'utf-8');
    await writeFile(join(srcDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf-8');
    await writeFile(join(srcDir, '.kb', 'kb.config.local.jsonc'), '{"secret":"never-snap"}\n', 'utf-8');
    await writeFile(join(srcDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n', 'utf-8');

    const rev1 = await computeWorkspaceRevision(srcDir);
    const rev2 = await computeWorkspaceRevision(srcDir);
    expect(rev1).toMatch(/^rev_[0-9a-f]+$/);
    expect(rev1).toBe(rev2);

    // Changing .kb/kb.config.local.jsonc must NOT change the workspace revision
    await writeFile(join(srcDir, '.kb', 'kb.config.local.jsonc'), '{"secret":"changed"}\n', 'utf-8');
    expect(await computeWorkspaceRevision(srcDir)).toBe(rev1);

    const snapshotKey = await persistWorkspaceSnapshot(srcDir, storeDir, 'proj-alpha', rev1);
    expect(snapshotKey).toBe(`projects/proj-alpha/${rev1}.json`);

    const storedStat = await stat(join(storeDir, snapshotKey));
    expect(storedStat.mode & 0o777).toBe(0o600);

    await materializeWorkspaceSnapshot(dstDir, storeDir, snapshotKey, {
      expectedProjectId: 'proj-alpha',
      expectedRevision: rev1,
    });
    expect(await readFile(join(dstDir, 'index.ts'), 'utf-8')).toBe('export const answer = 42;\n');
    expect(await readFile(join(dstDir, 'nested', 'data.json'), 'utf-8')).toBe('{"ok":true}\n');
    expect(await computeWorkspaceRevision(dstDir)).toBe(rev1);

    // Ignored directories must not be persisted
    await expect(readFile(join(dstDir, '.git', 'HEAD'), 'utf-8')).rejects.toThrow();
    await expect(readFile(join(dstDir, '.kb', 'kb.config.local.jsonc'), 'utf-8')).rejects.toThrow();
    await expect(readFile(join(dstDir, 'node_modules', 'pkg', 'index.js'), 'utf-8')).rejects.toThrow();

    // Manifest containing .kb/kb.config.local.jsonc must be rejected on materialize
    const kbInjectKey = 'projects/proj-alpha/rev_kbinject.json';
    await writeFile(
      join(storeDir, kbInjectKey),
      JSON.stringify({
        version: 1,
        projectId: 'proj-alpha',
        revision: 'rev_kbinject',
        createdAt: new Date().toISOString(),
        files: [
          {
            path: '.kb/kb.config.local.jsonc',
            contentBase64: Buffer.from('{"evil":true}').toString('base64'),
          },
        ],
      }),
      'utf-8',
    );
    await expect(
      materializeWorkspaceSnapshot(dstDir, storeDir, kbInjectKey),
    ).rejects.toThrow(/excluded/i);

    // Traversal keys must be rejected
    await expect(
      materializeWorkspaceSnapshot(dstDir, storeDir, '../escape.json'),
    ).rejects.toThrow(/invalid|escape|traversal/i);
    await expect(
      materializeWorkspaceSnapshot(dstDir, storeDir, '/etc/passwd'),
    ).rejects.toThrow(/invalid|escape|absolute/i);
  });

  // case: S-421.2
  it('supports cross-node snapshot failover via remoteStore, prunes stale files, and rejects tampering or mismatches', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const {
      computeWorkspaceRevision,
      createGatewaySnapshotRemoteStore,
      persistWorkspaceSnapshot,
      materializeWorkspaceSnapshot,
    } = await import('../workspace-snapshot.js');

    // Enforce HTTPS in createGatewaySnapshotRemoteStore
    expect(() =>
      createGatewaySnapshotRemoteStore({
        gatewayUrl: 'http://gateway.evil.example',
        hostId: 'host-a',
        getMachineToken: () => 'tok',
      }),
    ).toThrow(/HTTPS/i);

    const root = await makeTempDir();
    const nodeAWs = join(root, 'node-a-ws');
    const nodeAStore = join(root, 'node-a-store');
    const nodeBWs = join(root, 'node-b-ws');
    const nodeBStore = join(root, 'node-b-store');

    const remoteObjects = new Map<string, SnapshotManifest>();
    const remoteFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const match = /^\/hosts\/[^/]+\/snapshots\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (!match) {
        return jsonResponse({ error: 'not found' }, 404);
      }
      const key = `${decodeURIComponent(match[1]!)}/${decodeURIComponent(match[2]!)}`;
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { manifest?: SnapshotManifest };
        expect(body.manifest).toBeDefined();
        remoteObjects.set(key, body.manifest!);
        return jsonResponse({ ok: true, data: { s3SnapshotKey: `projects/${key}.json` } }, 200);
      }
      const found = remoteObjects.get(key);
      if (!found) {
        return jsonResponse({ error: 'missing' }, 404);
      }
      return jsonResponse({ ok: true, data: { manifest: found } });
    });

    const remoteStoreA = createGatewaySnapshotRemoteStore({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-a',
      getMachineToken: () => 'kbl_machine_a',
      fetchImpl: remoteFetch,
    });
    const remoteStoreB = createGatewaySnapshotRemoteStore({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-b',
      getMachineToken: () => 'kbl_machine_b',
      fetchImpl: remoteFetch,
    });

    await mkdir(join(nodeAWs, 'src'), { recursive: true });
    await writeFile(join(nodeAWs, 'src', 'app.ts'), 'export const v = 2;\n', 'utf-8');
    const rev = await computeWorkspaceRevision(nodeAWs);

    // Mismatched declared revision fails closed on persist
    await expect(
      persistWorkspaceSnapshot(nodeAWs, nodeAStore, 'proj-x', 'rev_wrong', { remoteStore: remoteStoreA }),
    ).rejects.toThrow(/revision mismatch/i);

    const key = await persistWorkspaceSnapshot(nodeAWs, nodeAStore, 'proj-x', rev, {
      remoteStore: remoteStoreA,
    });
    expect(remoteObjects.has(`proj-x/${rev}`)).toBe(true);

    // Seed node B workspace with a stale file + ignored .kb file
    await mkdir(join(nodeBWs, '.kb'), { recursive: true });
    await writeFile(join(nodeBWs, 'stale-old-file.ts'), 'should be pruned', 'utf-8');
    await writeFile(join(nodeBWs, '.kb', 'kb.config.local.jsonc'), '{"keep":true}', 'utf-8');

    // Cross-node materialize: node B local cache misses, downloads from remoteStoreB, caches 0o600
    await materializeWorkspaceSnapshot(nodeBWs, nodeBStore, key, {
      expectedProjectId: 'proj-x',
      expectedRevision: rev,
      remoteStore: remoteStoreB,
    });

    expect(await readFile(join(nodeBWs, 'src', 'app.ts'), 'utf-8')).toBe('export const v = 2;\n');
    await expect(readFile(join(nodeBWs, 'stale-old-file.ts'), 'utf-8')).rejects.toThrow();
    expect(await readFile(join(nodeBWs, '.kb', 'kb.config.local.jsonc'), 'utf-8')).toBe('{"keep":true}');
    const cachedStat = await stat(join(nodeBStore, key));
    expect(cachedStat.mode & 0o777).toBe(0o600);

    // projectId / revision mismatch rejected
    await expect(
      materializeWorkspaceSnapshot(nodeBWs, nodeBStore, key, {
        expectedProjectId: 'proj-other',
      }),
    ).rejects.toThrow(/projectId mismatch/i);
    await expect(
      materializeWorkspaceSnapshot(nodeBWs, nodeBStore, key, {
        expectedProjectId: 'proj-x',
        expectedRevision: 'rev_other',
      }),
    ).rejects.toThrow(/revision mismatch/i);

    // Tampered manifest rejected BEFORE modifying workspaceDir
    const untouchedWs = join(root, 'untouched-ws');
    await mkdir(untouchedWs, { recursive: true });
    await writeFile(join(untouchedWs, 'keep.txt'), 'original', 'utf-8');
    const tamperedManifest = JSON.parse(await readFile(join(nodeBStore, key), 'utf-8')) as SnapshotManifest;
    const tamperedObj: SnapshotManifest = {
      ...tamperedManifest,
      files: [
        {
          path: 'src/app.ts',
          contentBase64: Buffer.from('export const v = 999;\n').toString('base64'),
          mode: 0o644,
        },
      ],
    };
    const tamperedStore = join(root, 'tampered-store');
    await mkdir(join(tamperedStore, 'projects', 'proj-x'), { recursive: true });
    await writeFile(join(tamperedStore, key), JSON.stringify(tamperedObj), 'utf-8');

    await expect(
      materializeWorkspaceSnapshot(untouchedWs, tamperedStore, key, {
        expectedProjectId: 'proj-x',
        expectedRevision: rev,
      }),
    ).rejects.toThrow(/integrity mismatch/i);
    expect(await readFile(join(untouchedWs, 'keep.txt'), 'utf-8')).toBe('original');
    await expect(readFile(join(untouchedWs, 'src', 'app.ts'), 'utf-8')).rejects.toThrow();
  });

  // case: S-424.1
  it('PreviewHandler proxies valid loopback requests, strips hop-by-hop headers, and rejects invalid ports or paths', async () => {
    const { PreviewHandler } = await import('../handlers/preview-handler.js');

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      const headers = new Headers({
        'content-type': 'text/plain',
        connection: 'keep-alive',
        'transfer-encoding': 'chunked',
        'x-app': 'hello',
      });
      headers.append('set-cookie', 'preview_pref=dark; Path=/');
      return new Response('preview-body', { status: 200, headers });
    });

    const handler = new PreviewHandler({ fetchImpl });

    const response = (await handler.handle({
      type: 'call',
      requestId: 'prev-1',
      adapter: 'preview',
      method: 'request',
      args: [
        {
          targetPort: 4173,
          path: '/app/index.html?v=1',
          method: 'GET',
          headers: {
            host: 'preview.evil.example',
            connection: 'x-hop',
            'x-hop': 'strip-me',
            'x-custom': 'keep-me',
          },
        },
      ],
    })) as {
      status: number;
      headers: Record<string, string>;
      setCookies: string[];
      bodyBase64: string;
    };

    expect(capturedUrl).toBe('http://127.0.0.1:4173/app/index.html?v=1');
    expect(capturedInit?.redirect).toBe('manual');
    const sentHeaders = new Headers(capturedInit?.headers);
    expect(sentHeaders.get('host')).toBeNull();
    expect(sentHeaders.get('connection')).toBeNull();
    expect(sentHeaders.get('x-hop')).toBeNull();
    expect(sentHeaders.get('x-custom')).toBe('keep-me');

    expect(response.status).toBe(200);
    expect(response.headers['x-app']).toBe('hello');
    expect(response.headers['connection']).toBeUndefined();
    expect(response.headers['transfer-encoding']).toBeUndefined();
    expect(response.setCookies).toEqual(['preview_pref=dark; Path=/']);
    expect(Buffer.from(response.bodyBase64, 'base64').toString('utf-8')).toBe('preview-body');

    // Reject protocol-relative paths and invalid ports
    await expect(
      handler.handle({
        type: 'call',
        requestId: 'prev-2',
        adapter: 'preview',
        method: 'request',
        args: [{ targetPort: 4173, path: '//evil.com/steal' }],
      }),
    ).rejects.toThrow(/path/i);

    await expect(
      handler.handle({
        type: 'call',
        requestId: 'prev-3',
        adapter: 'preview',
        method: 'request',
        args: [{ targetPort: 0, path: '/' }],
      }),
    ).rejects.toThrow(/port/i);

    await expect(
      handler.handle({
        type: 'call',
        requestId: 'prev-4',
        adapter: 'preview',
        method: 'request',
        args: [{ targetPort: 70000, path: '/' }],
      }),
    ).rejects.toThrow(/port/i);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // case: S-421.1
  it('persists digest-pinned containerImage via enroll CLI/env and rejects mutable images on cloud nodes', async () => {
    const { AgentConfigSchema } = await import('@kb-labs/host-agent-contracts');
    const mod = await import('../enroll-cli.js');
    const dir = await makeTempDir();
    const configPath = join(dir, 'agent-pinned.json');
    const pinnedImage = `ghcr.io/kb-labs/runtime@sha256:${'b'.repeat(64)}`;

    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        {
          data: {
            hostId: 'host-pin-1',
            machineToken: 'kbl_machine_pin',
            status: 'offline',
          },
        },
        201,
      ),
    );

    const okExit = await mod.runEnrollCommand(
      [
        '--gateway-url',
        'https://gateway.example.com',
        '--namespace',
        'ns-dist',
        '--host-type',
        'cloud',
        '--execution-mode',
        'container',
        '--container-image',
        pinnedImage,
        '--workspace',
        dir,
        '--config',
        configPath,
      ],
      {
        env: { KB_ENROLL_TOKEN: ['kbl_enroll', 'pin_123'].join('_') },
        fetchImpl,
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    expect(okExit).toBe(0);
    const saved = JSON.parse(await readFile(configPath, 'utf-8')) as unknown;
    const parsed = AgentConfigSchema.safeParse(saved);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.execution.containerImage).toBe(pinnedImage);
    }

    // Rejects mutable image on cloud nodes (via CLI flag and env fallback)
    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'https://gateway.example.com',
        namespaceId: 'ns-dist',
        hostType: 'cloud',
        executionMode: 'container',
        containerImage: 'node:20-alpine',
        credentialsPath: join(dir, 'agent-mutable.json'),
        env: { KB_ENROLL_TOKEN: ['kbl_enroll', 'mut_123'].join('_') },
        fetchImpl,
      }),
    ).rejects.toThrow(/digest|sha256/i);

    await expect(
      enrollNodeFromEnv({
        gatewayUrl: 'https://gateway.example.com',
        namespaceId: 'ns-dist',
        hostType: 'cloud',
        executionMode: 'container',
        credentialsPath: join(dir, 'agent-mutable-env.json'),
        env: {
          KB_ENROLL_TOKEN: 'kbl_enroll_mut_env_123',
          KB_PLUGIN_CONTAINER_IMAGE: 'ghcr.io/kb-labs/runtime:latest',
        },
        fetchImpl,
      }),
    ).rejects.toThrow(/digest|sha256/i);
  });

  // case: S-421.2
  it('aborts execution when lease expires without renewal after 5xx/network errors and extends deadline on 200 renewal', async () => {
    // 1. Renewal returns 500 -> hard deadline timer aborts execution & returns fenced without /complete
    let completeCount = 0;
    let abortReason: unknown;
    const fetch500 = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        return jsonResponse({
          data: {
            lease: {
              leaseId: 'lease-expire',
              taskId: 'task-expire',
              epoch: 7,
              projectId: 'proj-expire',
              leaseExpiresAt: Date.now() + 60,
            },
          },
        });
      }
      if (url.endsWith('/leases/lease-expire/renew')) {
        return jsonResponse({ error: 'gateway down' }, 500);
      }
      completeCount++;
      return jsonResponse({ data: { status: 'completed' } });
    });

    const worker500 = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      renewIntervalMs: 15,
      executeTask: async (_task, signal) => {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 400);
          signal?.addEventListener(
            'abort',
            () => {
              abortReason = signal.reason;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return { result: { late: true } };
      },
      fetchImpl: fetch500,
    });

    const expiredOutcome = await worker500.pollOnce();
    expect(expiredOutcome).toEqual({
      status: 'fenced',
      taskId: 'task-expire',
      leaseId: 'lease-expire',
      epoch: 7,
    });
    expect(abortReason).toBeInstanceOf(Error);
    expect((abortReason as Error).message).toContain('Lease expired without renewal');
    expect(completeCount).toBe(0);

    // 2. Renewal returns 200 with extended leaseExpiresAt -> task completes cleanly
    const fetchExtend = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        return jsonResponse({
          data: {
            lease: {
              leaseId: 'lease-ext',
              taskId: 'task-ext',
              epoch: 8,
              projectId: 'proj-ext',
              leaseExpiresAt: Date.now() + 50,
            },
          },
        });
      }
      if (url.endsWith('/leases/lease-ext/renew')) {
        return jsonResponse({
          data: { status: 'renewed', leaseExpiresAt: Date.now() + 500 },
        });
      }
      return jsonResponse({ data: { status: 'completed' } });
    });

    const workerExtend = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      renewIntervalMs: 15,
      executeTask: async (_task, signal) => {
        await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
        expect(signal?.aborted).toBe(false);
        return { result: { extended: true } };
      },
      fetchImpl: fetchExtend,
    });

    const extendedOutcome = await workerExtend.pollOnce();
    expect(extendedOutcome).toEqual({
      status: 'completed',
      taskId: 'task-ext',
      leaseId: 'lease-ext',
      epoch: 8,
      result: { extended: true },
    });
  });

  // case: S-421.2
  it('retries /complete up to 3 times on 5xx/network errors, fails immediately on 400, and fences immediately on 409', async () => {
    let attempts = 0;
    const retryFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        return jsonResponse({
          data: {
            lease: {
              leaseId: 'lease-retry',
              taskId: 'task-retry',
              epoch: 2,
              projectId: 'proj-retry',
            },
          },
        });
      }
      attempts++;
      if (attempts === 1) {
        return jsonResponse({ error: 'transient 502' }, 502);
      }
      if (attempts === 2) {
        throw new Error('ECONNRESET');
      }
      return jsonResponse({ data: { status: 'completed' } });
    });

    const retryWorker = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      completeRetryDelayMs: 5,
      executeTask: async () => ({ result: { retried: true } }),
      fetchImpl: retryFetch,
    });

    const retryOutcome = await retryWorker.pollOnce();
    expect(retryOutcome.status).toBe('completed');
    expect(attempts).toBe(3);

    // 400 must throw immediately without retrying
    let badReqAttempts = 0;
    const badReqFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/leases/claim')) {
        return jsonResponse({
          data: {
            lease: {
              leaseId: 'lease-400',
              taskId: 'task-400',
              epoch: 2,
              projectId: 'proj-400',
            },
          },
        });
      }
      badReqAttempts++;
      return jsonResponse({ error: 'bad request' }, 400);
    });

    const badReqWorker = new PullLeaseWorker({
      gatewayUrl: 'https://gateway.example.com',
      hostId: 'host-ml-1',
      getMachineToken: () => 'kbl_machine_ml',
      completeRetryDelayMs: 5,
      executeTask: async () => ({ result: {} }),
      fetchImpl: badReqFetch,
    });

    await expect(badReqWorker.pollOnce()).rejects.toThrow(/HTTP 400/);
    expect(badReqAttempts).toBe(1);
  });

  // case: S-421.2
  it('refuses persistWorkspaceSnapshot when KB_PROJECT_EXECUTION_RESIDENCY is local-only', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { persistWorkspaceSnapshot } = await import('../workspace-snapshot.js');

    const root = await makeTempDir();
    const srcDir = join(root, 'src-ws');
    const storeDir = join(root, 'snapshots');
    await mkdir(srcDir, { recursive: true });
    await writeFile(join(srcDir, 'secret.txt'), 'local only', 'utf-8');

    const prev = process.env.KB_PROJECT_EXECUTION_RESIDENCY;
    process.env.KB_PROJECT_EXECUTION_RESIDENCY = 'local-only';
    try {
      await expect(
        persistWorkspaceSnapshot(srcDir, storeDir, 'proj-local', 'rev_abc'),
      ).rejects.toThrow(/local-only/i);
    } finally {
      if (prev === undefined) {
        delete process.env.KB_PROJECT_EXECUTION_RESIDENCY;
      } else {
        process.env.KB_PROJECT_EXECUTION_RESIDENCY = prev;
      }
    }
  });

  // case: S-422.2
  it('materializes immutable clean-ref baseline, isolates from dirty sticky workspace, cleans up, and fails closed without revision (P1-9)', async () => {
    const { access, mkdir, readFile, writeFile } = await import('node:fs/promises');
    const { executeClaimedCloudLeaseTask } = await import('../daemon.js');
    const { computeWorkspaceRevision, persistWorkspaceSnapshot } = await import('../workspace-snapshot.js');

    const root = await makeTempDir();
    const baselineSrc = join(root, 'baseline-src');
    const workspaceRoot = join(root, 'workspaces');
    const snapshotStoreDir = join(root, 'snapshots');
    await mkdir(baselineSrc, { recursive: true });
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(join(baselineSrc, 'clean.txt'), 'baseline-v1', 'utf-8');
    const baselineRev = await computeWorkspaceRevision(baselineSrc);
    const baselineKey = await persistWorkspaceSnapshot(baselineSrc, snapshotStoreDir, 'proj-iso', baselineRev);

    const observedWorkspaces: Array<{ taskId: string; dir: string; sawDirty: boolean; cleanContent: string }> = [];
    const executionHandler = {
      handle: async (call: { args: unknown[]; requestId: string }) => {
        const req = call.args[0] as { workspaceDir?: string; executionId: string };
        const dir = req.workspaceDir!;
        if (req.executionId === 'sticky-1') {
          await writeFile(join(dir, 'clean.txt'), 'dirty-v2', 'utf-8');
          await writeFile(join(dir, 'dirty.txt'), 'interactive uncommitted edit', 'utf-8');
          return { written: true };
        }
        let sawDirty = false;
        try {
          await access(join(dir, 'dirty.txt'));
          sawDirty = true;
        } catch {
          sawDirty = false;
        }
        const cleanContent = await readFile(join(dir, 'clean.txt'), 'utf-8');
        observedWorkspaces.push({ taskId: req.executionId, dir, sawDirty, cleanContent });
        if (req.executionId === 'clean-ref-throw') {
          throw new Error('simulated cron crash');
        }
        await writeFile(join(dir, 'cron-temp.txt'), 'ephemeral', 'utf-8');
        return { cronOk: true };
      },
    };

    // 1. Sticky interactive task leaves dirty.txt and mutates clean.txt -> dirty-v2
    const stickyOutcome = await executeClaimedCloudLeaseTask(
      { workspaceRoot, snapshotStoreDir, executionHandler },
      {
        leaseId: 'lease-sticky',
        taskId: 'sticky-1',
        epoch: 1,
        projectId: 'proj-iso',
        pluginId: '@kb-labs/agents',
        handlerRef: 'dist/run.js',
        workspaceMode: 'sticky',
        stickyInteractive: true,
      },
    );
    expect(stickyOutcome.s3SnapshotKey).toMatch(/^projects\/proj-iso\/rev_/);
    const stickyDir = join(workspaceRoot, 'proj-iso');
    expect(await readFile(join(stickyDir, 'dirty.txt'), 'utf-8')).toBe('interactive uncommitted edit');
    expect(await readFile(join(stickyDir, 'clean.txt'), 'utf-8')).toBe('dirty-v2');

    // 2. Clean-ref without immutable source revision MUST fail closed
    await expect(
      executeClaimedCloudLeaseTask(
        { workspaceRoot, snapshotStoreDir, executionHandler },
        {
          leaseId: 'lease-cron-empty',
          taskId: 'clean-ref-empty',
          epoch: 2,
          projectId: 'proj-iso',
          pluginId: '@kb-labs/workflow',
          handlerRef: 'dist/cron.js',
          workspaceMode: 'clean-ref',
          stickyInteractive: false,
        },
      ),
    ).rejects.toThrow(/requires an immutable source snapshot revision/i);

    // 3. Clean-ref cron task materializes baseline-v1 in isolated .kb-clean-ref dir and cleans up
    const cronOutcome = await executeClaimedCloudLeaseTask(
      { workspaceRoot, snapshotStoreDir, executionHandler },
      {
        leaseId: 'lease-cron',
        taskId: 'clean-ref-cron',
        epoch: 3,
        projectId: 'proj-iso',
        pluginId: '@kb-labs/workflow',
        handlerRef: 'dist/cron.js',
        workspaceMode: 'clean-ref',
        stickyInteractive: false,
        s3SnapshotKey: baselineKey,
        workspaceRevision: baselineRev,
      },
    );
    expect(cronOutcome.result).toEqual({ cronOk: true });
    expect(cronOutcome.s3SnapshotKey).toBeUndefined();
    expect(observedWorkspaces[0]?.sawDirty).toBe(false);
    expect(observedWorkspaces[0]?.cleanContent).toBe('baseline-v1');
    expect(observedWorkspaces[0]?.dir).not.toBe(stickyDir);
    await expect(access(observedWorkspaces[0]!.dir)).rejects.toThrow();
    // Sticky dirty.txt and dirty-v2 remain untouched
    expect(await readFile(join(stickyDir, 'dirty.txt'), 'utf-8')).toBe('interactive uncommitted edit');
    expect(await readFile(join(stickyDir, 'clean.txt'), 'utf-8')).toBe('dirty-v2');

    // 4. Clean-ref directory is also removed when handler throws
    await expect(
      executeClaimedCloudLeaseTask(
        { workspaceRoot, snapshotStoreDir, executionHandler },
        {
          leaseId: 'lease-cron-err',
          taskId: 'clean-ref-throw',
          epoch: 4,
          projectId: 'proj-iso',
          pluginId: '@kb-labs/workflow',
          handlerRef: 'dist/cron.js',
          workspaceMode: 'clean-ref',
          stickyInteractive: false,
          s3SnapshotKey: baselineKey,
          workspaceRevision: baselineRev,
        },
      ),
    ).rejects.toThrow('simulated cron crash');
    await expect(access(observedWorkspaces[1]!.dir)).rejects.toThrow();
  });

  // case: S-421.1
  it('supports --connect and --socket in runEnrollCommand and stays idle on disabled lease queue 404', async () => {
    const mod = await import('../enroll-cli.js');
    const dir = await makeTempDir();
    const configPath = join(dir, 'agent-connect.json');
    const socketPath = join(dir, 'custom.sock');
    const startDaemonImpl = vi.fn().mockResolvedValue(undefined);

    expect(mod.hasConnectFlag(['--gateway-url', 'http://localhost:4060', '--connect'])).toBe(true);
    expect(mod.hasConnectFlag(['--gateway-url', 'http://localhost:4060'])).toBe(false);

    const fetchEnroll = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        {
          data: {
            hostId: 'host-conn-1',
            machineToken: 'kbl_machine_conn',
            status: 'offline',
          },
        },
        201,
      ),
    );

    const exitCode = await mod.runEnrollCommand(
      [
        '--gateway-url',
        'http://localhost:4060',
        '--namespace',
        'local',
        '--workspace',
        dir,
        '--config',
        configPath,
        '--socket',
        socketPath,
        '--host-type',
        'local',
        '--connect',
      ],
      {
        env: { KB_ENROLL_TOKEN: 'kbl_enroll_connect_123' },
        fetchImpl: fetchEnroll,
        startDaemonImpl,
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    expect(exitCode).toBe(0);
    expect(startDaemonImpl).toHaveBeenCalledWith({ configPath, socketPath });

    // Lease queue disabled 404 returns idle instead of throwing a poll error loop
    const worker = new PullLeaseWorker({
      gatewayUrl: 'http://localhost:4060',
      hostId: 'host-conn-1',
      getMachineToken: () => 'kbl_machine_conn',
      executeTask: async () => ({ result: {} }),
      fetchImpl: vi.fn<typeof fetch>(async () =>
        jsonResponse({ error: { message: 'Execution lease queue is not enabled.' } }, 404),
      ),
    });
    expect(await worker.pollOnce()).toEqual({ status: 'idle' });
  });
});
