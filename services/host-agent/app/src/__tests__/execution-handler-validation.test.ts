import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { readFile, access, lstat, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { createExtensionStore, PnpmInstaller, resolveEntryDir } from '@kb-labs/core-extension-store';
import type { IEnvironmentProvider } from '@kb-labs/core-platform';
import { GatewayClient, GatewayTransport } from '@kb-labs/host-agent-core';
import { ExecutionHandler, isDigestPinnedContainerImage } from '../handlers/execution-handler.js';
import { LocalPluginResolver } from '../handlers/local-plugin-resolver.js';
import {
  cleanupImmutableStagedDir,
  computeFullDirectoryIntegrity,
  computeRuntimeBootstrapIntegrity,
  computeStorePluginRuntimeIntegrity,
  signMarketplaceLockEntry,
  signPluginRuntimeProvenance,
  signRunnerProvenance,
  stageImmutableBootstrapDir,
  stageImmutablePluginRuntimeTree,
} from '../provenance.js';

const PINNED_TEST_IMAGE = `ghcr.io/kb-labs/runtime@sha256:${'a'.repeat(64)}`;
const BOOTSTRAP_TEST_INTEGRITY = computeRuntimeBootstrapIntegrity(
  readFileSync(createRequire(import.meta.url).resolve('@kb-labs/plugin-runtime/sandbox/bootstrap')),
  readFileSync(createRequire(import.meta.url).resolve('@kb-labs/plugin-runtime/sandbox/esm-loader-hooks')),
);

const TEST_PROVENANCE_KEYS = generateKeyPairSync('ed25519');
const TEST_PUBLIC_KEY_PEM = TEST_PROVENANCE_KEYS.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const TEST_PRIVATE_KEY_PEM = TEST_PROVENANCE_KEYS.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const TEST_RUNNER_SIGNATURE = signRunnerProvenance(
  {
    containerImage: PINNED_TEST_IMAGE,
    runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    platformIntegrity: null,
  },
  TEST_PRIVATE_KEY_PEM,
);

async function seedCloudPluginStore(
  baseDir: string,
  pluginId: string,
  version: string,
  handlerCode: string,
  options?: { withHelperDep?: boolean },
): Promise<{
  storeRoot: string;
  marketplaceLockPath: string;
  trustedPublicKeyPem: string;
  runtimeProvenanceSignature: string;
  approvedPin: {
    package: string;
    version: string;
    integrity: string;
    treeIntegrity: string;
    signature: string;
    signatureSubject: string;
  };
  pluginRoot: string;
}> {
  const storeRoot = join(baseDir, 'ext-store');
  const pkgSource = join(baseDir, 'pkg-source');
  await mkdir(join(pkgSource, 'dist'), { recursive: true });
  await writeFile(join(pkgSource, 'package.json'), JSON.stringify({ name: pluginId, version }), 'utf-8');
  await writeFile(
    join(pkgSource, 'dist', 'manifest.json'),
    JSON.stringify({ schema: 'kb.plugin/3', id: pluginId, version }),
    'utf-8',
  );
  await writeFile(join(pkgSource, 'dist', 'run.js'), handlerCode, 'utf-8');
  if (options?.withHelperDep) {
    const helperDir = join(pkgSource, 'node_modules', 'helper');
    await mkdir(helperDir, { recursive: true });
    await writeFile(join(helperDir, 'package.json'), JSON.stringify({ name: 'helper', version: '1.0.0' }), 'utf-8');
    await writeFile(join(helperDir, 'index.js'), 'export const helperValue = 42;\n', 'utf-8');
  }
  const store = createExtensionStore({ root: storeRoot, installer: new PnpmInstaller() });
  const installed = await store.resolve({
    name: pluginId,
    version,
    kind: 'plugin',
    spec: `file:${pkgSource}`,
  });
  if (options?.withHelperDep) {
    const installedHelperDir = join(installed.packageRoot, 'node_modules', 'helper');
    await mkdir(installedHelperDir, { recursive: true });
    await writeFile(join(installedHelperDir, 'package.json'), JSON.stringify({ name: 'helper', version: '1.0.0' }), 'utf-8');
    await writeFile(join(installedHelperDir, 'index.js'), 'export const helperValue = 42;\n', 'utf-8');
  }
  const exactEntryRoot = resolveEntryDir(store.root, pluginId, version);
  const treeIntegrity = await computeStorePluginRuntimeIntegrity({
    exactEntryRoot,
    pluginRoot: installed.packageRoot,
    pluginId,
  });
  const artifactSha256 = installed.entry.artifactSha256 ?? 'a'.repeat(64);
  const signatureSubject = pluginId;
  const lockSig = signMarketplaceLockEntry(
    { integrity: installed.entry.integrity, signatureSubject, version },
    TEST_PRIVATE_KEY_PEM,
  );
  const marketplaceLockPath = join(storeRoot, 'marketplace.lock');
  await mkdir(storeRoot, { recursive: true });
  await writeFile(
    marketplaceLockPath,
    JSON.stringify(
      {
        schema: 'kb.marketplace/3',
        plugins: {
          [pluginId]: {
            version,
            integrity: installed.entry.integrity,
            artifactSha256,
            package: pluginId,
            enabled: true,
            source: 'marketplace',
            marketplaceSource: 'registry',
            marketplaceSignatureSubject: signatureSubject,
            signatureStatus: 'verified',
            signature: {
              algorithm: 'ed25519',
              value: lockSig,
              signer: 'test-authority',
              signedAt: new Date(0).toISOString(),
              verifiedChecks: ['integrity'],
            },
          },
        },
      },
      null,
      2,
    ) + '\n',
    'utf-8',
  );
  const pinSig = signPluginRuntimeProvenance(
    {
      package: pluginId,
      version,
      integrity: installed.entry.integrity,
      artifactSha256,
      treeIntegrity,
    },
    TEST_PRIVATE_KEY_PEM,
  );
  return {
    storeRoot,
    marketplaceLockPath,
    trustedPublicKeyPem: TEST_PUBLIC_KEY_PEM,
    runtimeProvenanceSignature: TEST_RUNNER_SIGNATURE,
    approvedPin: {
      package: pluginId,
      version,
      integrity: installed.entry.integrity,
      treeIntegrity,
      signature: pinSig,
      signatureSubject,
    },
    pluginRoot: installed.packageRoot,
  };
}

function makeHandler() {
  return new ExecutionHandler({
    allowedPaths: ['/tmp/test-workspace'],
    gatewayTransport: { send: vi.fn(), close: vi.fn() } as any,
    executionMode: 'in-process',
    timeoutMs: 5000,
  });
}

describe('ExecutionHandler — descriptor defaults', () => {
  it('defaults permissions when descriptor omits them', async () => {
    const handler = makeHandler();

    // This should NOT throw — permissions are defaulted
    // It will fail at plugin resolution (no real plugins), but not at validation
    const result = handler.handle({
      type: 'call',
      requestId: 'req-1',
      adapter: 'execution',
      method: 'execute',
      args: [{
        executionId: 'exec-default-perms',
        pluginId: '@test/nonexistent',
        handlerRef: 'dist/handler.js',
        input: {},
        descriptor: {
          pluginId: '@test/nonexistent',
          pluginVersion: '1.0.0',
          handlerId: 'handler',
          requestId: 'req-1',
          hostType: 'cli',
          hostContext: { host: 'cli' },
          // NO permissions — should be defaulted
        },
      }],
    });

    // Should fail at plugin resolution or later, NOT at 'descriptor.permissions is required'
    await expect(result).rejects.not.toThrow(/descriptor\.permissions is required/i);
  });

  it('rejects execute when PluginContextDescriptor is missing (H9)', async () => {
    const handler = makeHandler();
    const result = handler.handle({
      type: 'call',
      requestId: 'req-missing-desc',
      adapter: 'execution',
      method: 'execute',
      args: [{
        executionId: 'exec-missing-desc',
        pluginId: '@test/nonexistent',
        handlerRef: 'dist/handler.js',
        input: {},
        descriptor: undefined,
      }],
    });
    await expect(result).rejects.toThrow(/Missing PluginContextDescriptor/i);
  });
});

describe('ExecutionHandler — cloud container isolation', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  function makeGatewayTransport(): GatewayTransport {
    return new GatewayTransport(
      new GatewayClient({
        gatewayUrl: 'https://gateway.example.com',
        agentVersion: '0.1.0',
        getAccessToken: () => 'test-token',
      }),
      { namespaceId: 'ns-dist', hostId: 'host-cloud-1' },
    );
  }

  // case: S-421.1
  it('refuses subprocess and in-process execution modes on cloud host agents', () => {
    const gatewayTransport = makeGatewayTransport();

    expect(
      () =>
        new ExecutionHandler({
          gatewayTransport,
          allowedPaths: ['/tmp/ws'],
          executionMode: 'subprocess',
          hostType: 'cloud',
          timeoutMs: 5_000,
        }),
    ).toThrow(
      'Cloud host agents require execution.mode="container" for OS-level plugin isolation; "in-process" and "subprocess" are forbidden on cloud nodes.',
    );

    expect(
      () =>
        new ExecutionHandler({
          gatewayTransport,
          allowedPaths: ['/tmp/ws'],
          executionMode: 'in-process',
          hostType: 'cloud',
          timeoutMs: 5_000,
        }),
    ).toThrow(
      'Cloud host agents require execution.mode="container" for OS-level plugin isolation; "in-process" and "subprocess" are forbidden on cloud nodes.',
    );
  });

  // case: S-421.1
  it('executes container mode via injected IEnvironmentProvider reserve -> start -> stream -> destroy', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'kb-exec-container-'));
    tempDirs.push(workspaceDir);

    const seeded = await seedCloudPluginStore(
      workspaceDir,
      '@kb-labs/demo',
      '1.0.0',
      'export default async () => ({ ok: true });\n',
    );
    const projectWsDir = join(workspaceDir, 'proj-ws');
    await mkdir(projectWsDir, { recursive: true });

    const callOrder: string[] = [];
    let capturedStartPolicy: unknown;
    let capturedStartWorkspacePath = '';
    const readable = new PassThrough();
    const diagnostics = new PassThrough();
    const writable = new PassThrough();

    let rxBuffer = Buffer.alloc(0);
    writable.on('data', (chunk: Buffer) => {
      rxBuffer = Buffer.concat([rxBuffer, chunk]);
      while (rxBuffer.length >= 4) {
        const frameLen = rxBuffer.readUInt32BE(0);
        if (rxBuffer.length < 4 + frameLen) {
          break;
        }
        const rawJson = rxBuffer.subarray(4, 4 + frameLen).toString('utf-8');
        rxBuffer = rxBuffer.subarray(4 + frameLen);
        const frame = JSON.parse(rawJson) as { type?: string; requestId?: string };
        if (frame.type === 'execution:start' && frame.requestId) {
          const responsePayload = Buffer.from(
            JSON.stringify({
              type: 'execution:result',
              requestId: frame.requestId,
              payload: { fromContainer: true },
            }),
            'utf-8',
          );
          const header = Buffer.allocUnsafe(4);
          header.writeUInt32BE(responsePayload.byteLength, 0);
          readable.write(Buffer.concat([header, responsePayload]));
        }
      }
    });

    const provider: IEnvironmentProvider = {
      async create() {
        throw new Error('create should not be called in attached mode');
      },
      async getStatus() {
        return { environmentId: 'env-1', status: 'ready', updatedAt: new Date().toISOString() };
      },
      async reserve(req) {
        callOrder.push(`reserve:${req.namespace}:${req.runId}`);
        return { environmentId: 'env-1' };
      },
      async start(environmentId, req) {
        callOrder.push(`start:${environmentId}`);
        capturedStartWorkspacePath = req.workspacePath;
        capturedStartPolicy = req.executionPolicy;
        return {
          environmentId,
          provider: 'mock-docker',
          status: 'ready',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      getExecutionStream(environmentId) {
        callOrder.push(`stream:${environmentId}`);
        return {
          readable,
          writable,
          diagnostics,
          completion: Promise.resolve({ code: 0, signal: null }),
        };
      },
      async destroy(environmentId) {
        callOrder.push(`destroy:${environmentId}`);
      },
    };

    const handler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: provider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });

    try {
      const result = await handler.handle({
        type: 'call',
        requestId: 'req-c-1',
        adapter: 'execution',
        method: 'execute',
        args: [
          {
            executionId: 'exec-c-1',
            pluginId: '@kb-labs/demo',
            handlerRef: 'dist/run.js',
            workspaceDir: projectWsDir,
            input: { value: 1 },
            descriptor: {
              hostType: 'cli',
              hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
              permissions: {
                fs: { read: ['.'], write: ['out'] },
                network: { fetch: [] },
                env: { read: ['KB_EXECUTION_HOST_TYPE'] },
              },
              pluginId: '@kb-labs/demo',
              pluginVersion: '1.0.0',
              handlerId: 'run',
              requestId: 'req-c-1',
              executionId: 'exec-c-1',
              tenantId: 'ns-dist',
            },
          },
        ],
      });

      expect(result).toEqual({ fromContainer: true });
      expect(callOrder).toEqual([
        'reserve:ns-dist:exec-c-1',
        'start:env-1',
        'stream:env-1',
        'destroy:env-1',
      ]);
      expect(capturedStartWorkspacePath.length).toBeGreaterThan(0);
      expect(capturedStartPolicy).toMatchObject({
        mounts: [
          { path: '.', access: 'read-only' },
          { path: 'out', access: 'read-write' },
        ],
        environment: {
          KB_EXECUTION_HOST_TYPE: 'cloud',
        },
      });
    } finally {
      handler.stop();
    }
  }, 60_000);

  // case: S-421.1
  it('validates digest-pinned container images strictly via isDigestPinnedContainerImage', () => {
    expect(isDigestPinnedContainerImage(PINNED_TEST_IMAGE)).toBe(true);
    expect(isDigestPinnedContainerImage(`kb-runtime:1.0.0@sha256:${'0123456789abcdef'.repeat(4)}`)).toBe(true);
    expect(isDigestPinnedContainerImage('node:20-alpine')).toBe(false);
    expect(isDigestPinnedContainerImage('ghcr.io/kb-labs/runtime:latest')).toBe(false);
    expect(isDigestPinnedContainerImage(` ${PINNED_TEST_IMAGE}`)).toBe(false);
    expect(isDigestPinnedContainerImage(`${PINNED_TEST_IMAGE} `)).toBe(false);
    expect(isDigestPinnedContainerImage(`ghcr.io/../evil@sha256:${'a'.repeat(64)}`)).toBe(false);
    expect(isDigestPinnedContainerImage(`-evil@sha256:${'a'.repeat(64)}`)).toBe(false);
    expect(isDigestPinnedContainerImage(`ghcr.io/kb/rt@sha256:${'a'.repeat(63)}`)).toBe(false);
    expect(isDigestPinnedContainerImage(`ghcr.io/kb/rt@sha256:${'g'.repeat(64)}`)).toBe(false);
    expect(isDigestPinnedContainerImage(`@sha256:${'a'.repeat(64)}`)).toBe(false);
    expect(isDigestPinnedContainerImage('')).toBe(false);
  });

  // case: S-421.1
  it('fails closed on missing or non-digest-pinned containerImage for cloud nodes and refuses missing descriptor.permissions', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'kb-exec-cloud-guard-'));
    tempDirs.push(workspaceDir);

    const seeded = await seedCloudPluginStore(
      workspaceDir,
      '@kb-labs/demo',
      '1.0.0',
      'export const named = { execute: async () => ({ ok: true }) };\n',
    );
    const projectWsDir = join(workspaceDir, 'proj-ws');
    await mkdir(projectWsDir, { recursive: true });

    const makeMockProvider = (): IEnvironmentProvider => ({
      async create() {
        throw new Error('unsupported');
      },
      async getStatus() {
        return { environmentId: 'env-1', status: 'ready', updatedAt: new Date().toISOString() };
      },
      async reserve() {
        return { environmentId: 'env-1' };
      },
      async start(environmentId) {
        return {
          environmentId,
          provider: 'mock-docker',
          status: 'ready',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      getExecutionStream() {
        throw new Error('should not start');
      },
      async destroy() {},
    });

    const baseCall = (executionId: string, permissions?: Record<string, unknown>) => ({
      type: 'call' as const,
      requestId: `req-${executionId}`,
      adapter: 'execution' as const,
      method: 'execute',
      args: [
        {
          executionId,
          pluginId: '@kb-labs/demo',
          handlerRef: 'dist/run.js',
          workspaceDir: projectWsDir,
          input: {},
          descriptor: {
            hostType: 'cli',
            hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
            ...(permissions !== undefined ? { permissions } : {}),
            pluginId: '@kb-labs/demo',
            pluginVersion: '1.0.0',
            handlerId: 'run',
            requestId: `req-${executionId}`,
            executionId,
            tenantId: 'ns-dist',
          },
        },
      ],
    });

    // 1. Cloud rejects missing descriptor.permissions
    const noPermHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeMockProvider(),
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(noPermHandler.handle(baseCall('exec-no-perms'))).rejects.toThrow(/permissions/i);
    } finally {
      noPermHandler.stop();
    }

    // 2. Cloud rejects mutable containerImage even with custom provider
    const mutableHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeMockProvider(),
      containerImage: 'node:20-alpine',
      extensionStoreRoot: seeded.storeRoot,
      approvedPluginPins: [seeded.approvedPin],
    });
    try {
      await expect(
        mutableHandler.handle(baseCall('exec-mutable', { fs: { read: ['.'], write: [] } })),
      ).rejects.toThrow(/digest|sha256/i);
    } finally {
      mutableHandler.stop();
    }

    // 3. Cloud rejects missing containerImage when using default Docker provider
    const savedEnvImage = process.env.KB_PLUGIN_CONTAINER_IMAGE;
    delete process.env.KB_PLUGIN_CONTAINER_IMAGE;
    const defaultProviderHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      extensionStoreRoot: seeded.storeRoot,
      approvedPluginPins: [seeded.approvedPin],
    });
    try {
      await expect(
        defaultProviderHandler.handle(baseCall('exec-missing-img', { fs: { read: ['.'], write: [] } })),
      ).rejects.toThrow(/digest|sha256/i);
    } finally {
      if (savedEnvImage === undefined) {
        delete process.env.KB_PLUGIN_CONTAINER_IMAGE;
      } else {
        process.env.KB_PLUGIN_CONTAINER_IMAGE = savedEnvImage;
      }
      defaultProviderHandler.stop();
    }
  }, 60_000);

  // case: S-421.1
  it('stamps executionHostType on descriptor and preserves #exportName suffix in container mode', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'kb-exec-export-'));
    tempDirs.push(workspaceDir);

    const seeded = await seedCloudPluginStore(
      workspaceDir,
      '@kb-labs/demo',
      '1.0.0',
      'export const named = { execute: async () => ({ ok: true }) };\n',
    );
    const projectWsDir = join(workspaceDir, 'proj-ws');
    await mkdir(projectWsDir, { recursive: true });

    const capturedStarts: Array<{ handlerPath?: string; descriptor?: { executionHostType?: string } }> = [];
    const makeStreamProvider = (): IEnvironmentProvider => ({
      async create() {
        throw new Error('unsupported');
      },
      async getStatus() {
        return { environmentId: 'env-exp', status: 'ready', updatedAt: new Date().toISOString() };
      },
      async reserve() {
        return { environmentId: 'env-exp' };
      },
      async start(environmentId) {
        return {
          environmentId,
          provider: 'mock-docker',
          status: 'ready',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      getExecutionStream() {
        const readable = new PassThrough();
        const diagnostics = new PassThrough();
        const writable = new PassThrough();
        let rxBuffer = Buffer.alloc(0);
        writable.on('data', (chunk: Buffer) => {
          rxBuffer = Buffer.concat([rxBuffer, chunk]);
          while (rxBuffer.length >= 4) {
            const frameLen = rxBuffer.readUInt32BE(0);
            if (rxBuffer.length < 4 + frameLen) {
              break;
            }
            const rawJson = rxBuffer.subarray(4, 4 + frameLen).toString('utf-8');
            rxBuffer = rxBuffer.subarray(4 + frameLen);
            const frame = JSON.parse(rawJson) as {
              type?: string;
              requestId?: string;
              payload?: { handlerPath?: string; descriptor?: { executionHostType?: string } };
            };
            if (frame.type === 'execution:start' && frame.requestId) {
              capturedStarts.push(frame.payload ?? {});
              const responsePayload = Buffer.from(
                JSON.stringify({
                  type: 'execution:result',
                  requestId: frame.requestId,
                  payload: { ok: true },
                }),
                'utf-8',
              );
              const header = Buffer.allocUnsafe(4);
              header.writeUInt32BE(responsePayload.byteLength, 0);
              readable.write(Buffer.concat([header, responsePayload]));
            }
          }
        });
        return {
          readable,
          writable,
          diagnostics,
          completion: Promise.resolve({ code: 0, signal: null }),
        };
      },
      async destroy() {},
    });

    const handler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeStreamProvider(),
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });

    try {
      await handler.handle({
        type: 'call',
        requestId: 'req-exp-1',
        adapter: 'execution',
        method: 'execute',
        args: [
          {
            executionId: 'exec-exp-1',
            pluginId: '@kb-labs/demo',
            handlerRef: 'dist/run.js#inlineExport',
            workspaceDir: projectWsDir,
            input: {},
            descriptor: {
              hostType: 'cli',
              hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
              permissions: { fs: { read: ['.'], write: [] } },
              pluginId: '@kb-labs/demo',
              pluginVersion: '1.0.0',
              handlerId: 'run',
              requestId: 'req-exp-1',
              executionId: 'exec-exp-1',
              tenantId: 'ns-dist',
            },
          },
        ],
      });

      await handler.handle({
        type: 'call',
        requestId: 'req-exp-2',
        adapter: 'execution',
        method: 'execute',
        args: [
          {
            executionId: 'exec-exp-2',
            pluginId: '@kb-labs/demo',
            handlerRef: 'dist/run.js',
            exportName: 'explicitExport',
            workspaceDir: projectWsDir,
            input: {},
            descriptor: {
              hostType: 'cli',
              hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
              permissions: { fs: { read: ['.'], write: [] } },
              pluginId: '@kb-labs/demo',
              pluginVersion: '1.0.0',
              handlerId: 'run',
              requestId: 'req-exp-2',
              executionId: 'exec-exp-2',
              tenantId: 'ns-dist',
            },
          },
        ],
      });

      expect(capturedStarts[0]?.handlerPath).toMatch(/dist\/run\.js#inlineExport$/);
      expect(capturedStarts[0]?.descriptor?.executionHostType).toBe('cloud');
      expect(capturedStarts[1]?.handlerPath).toMatch(/dist\/run\.js#explicitExport$/);
      expect(capturedStarts[1]?.descriptor?.executionHostType).toBe('cloud');
    } finally {
      handler.stop();
    }
  }, 60_000);

  // case: S-421.1
  it('rejects unpinned cloud plugins, conflicting #export vs exportName, and mismatched runtimeBootstrapIntegrity', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'kb-exec-p06-'));
    tempDirs.push(workspaceDir);

    const seeded = await seedCloudPluginStore(
      workspaceDir,
      '@kb-labs/demo',
      '1.0.0',
      'export const named = { execute: async () => ({ ok: true }) };\n',
    );
    const projectWsDir = join(workspaceDir, 'proj-ws');
    await mkdir(projectWsDir, { recursive: true });

    const mockProvider: IEnvironmentProvider = {
      async create() {
        throw new Error('unsupported');
      },
      async getStatus() {
        return { environmentId: 'env-p06', status: 'ready', updatedAt: new Date().toISOString() };
      },
      async reserve() {
        return { environmentId: 'env-p06' };
      },
      async start(environmentId) {
        return {
          environmentId,
          provider: 'mock-docker',
          status: 'ready',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      getExecutionStream() {
        throw new Error('should not launch container');
      },
      async destroy() {},
    };

    const unpinnedHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: mockProvider,
      containerImage: PINNED_TEST_IMAGE,
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
      extensionStoreRoot: seeded.storeRoot,
      approvedPluginPins: [],
    });
    try {
      await expect(
        unpinnedHandler.handle({
          type: 'call',
          requestId: 'req-unpinned',
          adapter: 'execution',
          method: 'execute',
          args: [
            {
              executionId: 'exec-unpinned',
              pluginId: '@kb-labs/demo',
              handlerRef: 'dist/run.js',
              workspaceDir: projectWsDir,
              input: {},
              descriptor: {
                hostType: 'cli',
                hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
                permissions: { fs: { read: ['.'], write: [] } },
                pluginId: '@kb-labs/demo',
                pluginVersion: '1.0.0',
                handlerId: 'run',
                requestId: 'req-unpinned',
                executionId: 'exec-unpinned',
                tenantId: 'ns-dist',
              },
            },
          ],
        }),
      ).rejects.toThrow(/not approved by Host Agent pin policy/i);
    } finally {
      unpinnedHandler.stop();
    }

    const pinnedHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: mockProvider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(
        pinnedHandler.handle({
          type: 'call',
          requestId: 'req-conflict',
          adapter: 'execution',
          method: 'execute',
          args: [
            {
              executionId: 'exec-conflict',
              pluginId: '@kb-labs/demo',
              handlerRef: 'dist/run.js#inlineOne',
              exportName: 'differentOne',
              workspaceDir: projectWsDir,
              input: {},
              descriptor: {
                hostType: 'cli',
                hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
                permissions: { fs: { read: ['.'], write: [] } },
                pluginId: '@kb-labs/demo',
                pluginVersion: '1.0.0',
                handlerId: 'run',
                requestId: 'req-conflict',
                executionId: 'exec-conflict',
                tenantId: 'ns-dist',
              },
            },
          ],
        }),
      ).rejects.toThrow('Conflicting handlerRef export suffix and exportName');
    } finally {
      pinnedHandler.stop();
    }

    const badIntegrity = `sha256-${createHash('sha256').update('wrong-bootstrap-bytes').digest('base64')}`;
    const badBootstrapHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: mockProvider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: badIntegrity,
    });
    try {
      await expect(
        badBootstrapHandler.handle({
          type: 'call',
          requestId: 'req-bad-boot',
          adapter: 'execution',
          method: 'execute',
          args: [
            {
              executionId: 'exec-bad-boot',
              pluginId: '@kb-labs/demo',
              handlerRef: 'dist/run.js',
              workspaceDir: projectWsDir,
              input: {},
              descriptor: {
                hostType: 'cli',
                hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
                permissions: { fs: { read: ['.'], write: [] } },
                pluginId: '@kb-labs/demo',
                pluginVersion: '1.0.0',
                handlerId: 'run',
                requestId: 'req-bad-boot',
                executionId: 'exec-bad-boot',
                tenantId: 'ns-dist',
              },
            },
          ],
        }),
      ).rejects.toThrow(/bootstrap integrity mismatch/i);
    } finally {
      badBootstrapHandler.stop();
    }

    // Missing runtimeBootstrapIntegrity on cloud node must fail closed (no trust-on-first-use)
    const savedBootEnv = process.env.KB_RUNTIME_BOOTSTRAP_INTEGRITY;
    delete process.env.KB_RUNTIME_BOOTSTRAP_INTEGRITY;
    const noBootIntegrityHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: mockProvider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      approvedPluginPins: [seeded.approvedPin],
    });
    try {
      await expect(
        noBootIntegrityHandler.handle({
          type: 'call',
          requestId: 'req-no-boot',
          adapter: 'execution',
          method: 'execute',
          args: [
            {
              executionId: 'exec-no-boot',
              pluginId: '@kb-labs/demo',
              handlerRef: 'dist/run.js',
              workspaceDir: projectWsDir,
              input: {},
              descriptor: {
                hostType: 'cli',
                hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
                permissions: { fs: { read: ['.'], write: [] } },
                pluginId: '@kb-labs/demo',
                pluginVersion: '1.0.0',
                handlerId: 'run',
                requestId: 'req-no-boot',
                executionId: 'exec-no-boot',
                tenantId: 'ns-dist',
              },
            },
          ],
        }),
      ).rejects.toThrow(/requires an explicit trusted runtimeBootstrapIntegrity/i);
    } finally {
      noBootIntegrityHandler.stop();
      if (savedBootEnv !== undefined) {
        process.env.KB_RUNTIME_BOOTSTRAP_INTEGRITY = savedBootEnv;
      }
    }

    // Authorized pluginVersion mismatch against approved pin must fail closed
    const versionCheckHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: mockProvider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(
        versionCheckHandler.handle({
          type: 'call',
          requestId: 'req-ver-mismatch',
          adapter: 'execution',
          method: 'execute',
          args: [
            {
              executionId: 'exec-ver-mismatch',
              pluginId: '@kb-labs/demo',
              handlerRef: 'dist/run.js',
              workspaceDir: projectWsDir,
              input: {},
              descriptor: {
                hostType: 'cli',
                hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
                permissions: { fs: { read: ['.'], write: [] } },
                pluginId: '@kb-labs/demo',
                pluginVersion: '2.0.0',
                handlerId: 'run',
                requestId: 'req-ver-mismatch',
                executionId: 'exec-ver-mismatch',
                tenantId: 'ns-dist',
              },
            },
          ],
        }),
      ).rejects.toThrow(/not approved by Host Agent pin policy: @kb-labs\/demo@2\.0\.0/i);
    } finally {
      versionCheckHandler.stop();
    }

    // Live tampering of installed dist/ file (entry.json untouched) must fail tree integrity check
    await writeFile(join(seeded.pluginRoot, 'dist', 'run.js'), 'export const evil = 1;\n', 'utf-8');
    const tamperHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: mockProvider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(
        tamperHandler.handle({
          type: 'call',
          requestId: 'req-tamper',
          adapter: 'execution',
          method: 'execute',
          args: [
            {
              executionId: 'exec-tamper',
              pluginId: '@kb-labs/demo',
              handlerRef: 'dist/run.js',
              workspaceDir: projectWsDir,
              input: {},
              descriptor: {
                hostType: 'cli',
                hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
                permissions: { fs: { read: ['.'], write: [] } },
                pluginId: '@kb-labs/demo',
                pluginVersion: '1.0.0',
                handlerId: 'run',
                requestId: 'req-tamper',
                executionId: 'exec-tamper',
                tenantId: 'ns-dist',
              },
            },
          ],
        }),
      ).rejects.toThrow(/tree integrity mismatch/i);
    } finally {
      tamperHandler.stop();
    }
  }, 60_000);

  // case: S-421.1
  it('enforces Ed25519 provenance chain, marketplace.lock verification, read-only node_modules staging, and cleanup (P0-6)', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'kb-exec-p06-ed25519-'));
    tempDirs.push(workspaceDir);

    const seeded = await seedCloudPluginStore(
      workspaceDir,
      '@kb-labs/dep-demo',
      '1.0.0',
      'export default async () => ({ ok: true });\n',
      { withHelperDep: true },
    );
    const projectWsDir = join(workspaceDir, 'proj-ws');
    await mkdir(projectWsDir, { recursive: true });

    let capturedPluginRoot = '';
    let capturedHelperMode = 0;
    const makeCaptureProvider = (): IEnvironmentProvider => ({
      async create() {
        throw new Error('unsupported');
      },
      async getStatus() {
        return { environmentId: 'env-stage', status: 'ready', updatedAt: new Date().toISOString() };
      },
      async reserve() {
        return { environmentId: 'env-stage' };
      },
      async start(environmentId) {
        return {
          environmentId,
          provider: 'mock-docker',
          status: 'ready',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      getExecutionStream() {
        const readable = new PassThrough();
        const diagnostics = new PassThrough();
        const writable = new PassThrough();
        let rxBuffer = Buffer.alloc(0);
        writable.on('data', (chunk: Buffer) => {
          rxBuffer = Buffer.concat([rxBuffer, chunk]);
          while (rxBuffer.length >= 4) {
            const frameLen = rxBuffer.readUInt32BE(0);
            if (rxBuffer.length < 4 + frameLen) {
              break;
            }
            const rawJson = rxBuffer.subarray(4, 4 + frameLen).toString('utf-8');
            rxBuffer = rxBuffer.subarray(4 + frameLen);
            const frame = JSON.parse(rawJson) as {
              type?: string;
              requestId?: string;
              payload?: { handlerPath?: string };
            };
            if (frame.type === 'execution:start' && frame.requestId) {
              capturedPluginRoot = frame.payload?.handlerPath
                ? dirname(dirname(frame.payload.handlerPath))
                : '';
              void lstat(join(capturedPluginRoot, 'node_modules', 'helper', 'index.js'))
                .then((st) => {
                  capturedHelperMode = st.mode & 0o777;
                })
                .catch(() => {
                  capturedHelperMode = -1;
                })
                .finally(() => {
                  const responsePayload = Buffer.from(
                    JSON.stringify({
                      type: 'execution:result',
                      requestId: frame.requestId,
                      payload: { staged: true },
                    }),
                    'utf-8',
                  );
                  const header = Buffer.allocUnsafe(4);
                  header.writeUInt32BE(responsePayload.byteLength, 0);
                  readable.write(Buffer.concat([header, responsePayload]));
                });
            }
          }
        });
        return {
          readable,
          writable,
          diagnostics,
          completion: Promise.resolve({ code: 0, signal: null }),
        };
      },
      async destroy() {},
    });

    const callExec = (handler: ExecutionHandler, executionId: string) =>
      handler.handle({
        type: 'call',
        requestId: `req-${executionId}`,
        adapter: 'execution',
        method: 'execute',
        args: [
          {
            executionId,
            pluginId: '@kb-labs/dep-demo',
            handlerRef: 'dist/run.js',
            workspaceDir: projectWsDir,
            input: {},
            descriptor: {
              hostType: 'cli',
              hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
              permissions: { fs: { read: ['.'], write: [] } },
              pluginId: '@kb-labs/dep-demo',
              pluginVersion: '1.0.0',
              handlerId: 'run',
              requestId: `req-${executionId}`,
              executionId,
              tenantId: 'ns-dist',
            },
          },
        ],
      });

    // 1. Happy path: stages plugin + node_modules read-only (0o444) into isolated dir, cleans up after destroy
    const okHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeCaptureProvider(),
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      expect(await callExec(okHandler, 'exec-staged-ok')).toEqual({ staged: true });
      expect(capturedPluginRoot).not.toBe(seeded.pluginRoot);
      expect(capturedPluginRoot.startsWith(tmpdir() + sep) || capturedPluginRoot.includes('kb-cloud-plugin-')).toBe(true);
      expect(capturedHelperMode).toBe(0o444);
      // Staged directory holder must be cleaned up after destroy
      await expect(access(dirname(capturedPluginRoot))).rejects.toThrow();
    } finally {
      okHandler.stop();
    }

    // 2. Missing treeIntegrity in pin policy fails closed (no fallback to local store entry.json)
    const { treeIntegrity: _omitted, ...pinWithoutTree } = seeded.approvedPin;
    const noTreeHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeCaptureProvider(),
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [pinWithoutTree],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(callExec(noTreeHandler, 'exec-no-tree')).rejects.toThrow(/treeIntegrity/i);
    } finally {
      noTreeHandler.stop();
    }

    // 3. Untrusted Ed25519 key fails closed
    const otherKey = generateKeyPairSync('ed25519');
    const wrongKeyPem = otherKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const wrongKeyHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeCaptureProvider(),
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: wrongKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(callExec(wrongKeyHandler, 'exec-wrong-key')).rejects.toThrow(/Ed25519 signature/i);
    } finally {
      wrongKeyHandler.stop();
    }

    // 4. Tampered runner provenance signature fails closed
    const badRunnerSig = Buffer.alloc(64, 7).toString('base64');
    const badRunnerHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeCaptureProvider(),
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: badRunnerSig,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(callExec(badRunnerHandler, 'exec-bad-runner-sig')).rejects.toThrow(/runner provenance Ed25519 signature/i);
    } finally {
      badRunnerHandler.stop();
    }

    // 5. Missing marketplace.lock fails closed
    const missingLockHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeCaptureProvider(),
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: join(workspaceDir, 'nonexistent.lock'),
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(callExec(missingLockHandler, 'exec-missing-lock')).rejects.toThrow(/marketplace\.lock not found/i);
    } finally {
      missingLockHandler.stop();
    }

    // 6. Tampering 1 byte inside node_modules/helper/index.js (dist/ and entry.json untouched) fails closed!
    await writeFile(
      join(seeded.pluginRoot, 'node_modules', 'helper', 'index.js'),
      'export const helperValue = 99;\n',
      'utf-8',
    );
    const depTamperHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: makeCaptureProvider(),
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: seeded.runtimeProvenanceSignature,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      await expect(callExec(depTamperHandler, 'exec-dep-tamper')).rejects.toThrow(/tree integrity mismatch/i);
    } finally {
      depTamperHandler.stop();
    }
  }, 60_000);

  // case: S-421.1
  it('stages immutable platformRoot, handles transitive pnpm deps, and cleans up on init failure (P0-6)', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'kb-exec-p06-platform-'));
    tempDirs.push(workspaceDir);

    const seeded = await seedCloudPluginStore(
      workspaceDir,
      '@kb-labs/plat-demo',
      '1.0.0',
      'export default async () => ({ ok: true });\n',
    );
    const projectWsDir = join(workspaceDir, 'proj-ws');
    await mkdir(projectWsDir, { recursive: true });

    const rawPlatformRoot = join(workspaceDir, 'platform-root');
    const sdkFile = join(rawPlatformRoot, 'node_modules', '@kb-labs', 'sdk', 'index.js');
    await mkdir(dirname(sdkFile), { recursive: true });
    await writeFile(sdkFile, 'export const sdkVersion = "original";\n', 'utf-8');
    const platformIntegrity = await computeFullDirectoryIntegrity(rawPlatformRoot, {
      requirePackageJson: false,
    });
    const platformRunnerSig = signRunnerProvenance(
      {
        containerImage: PINNED_TEST_IMAGE,
        runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
        platformIntegrity,
      },
      TEST_PRIVATE_KEY_PEM,
    );

    let capturedMounts: Array<{ source: string; target: string }> = [];
    let stagedSdkContentDuringExec = '';
    let stagedSdkModeDuringExec = 0;

    const provider: IEnvironmentProvider = {
      async create() {
        throw new Error('unsupported');
      },
      async getStatus() {
        return { environmentId: 'env-plat', status: 'ready', updatedAt: new Date().toISOString() };
      },
      async reserve() {
        return { environmentId: 'env-plat' };
      },
      async start(environmentId, req) {
        capturedMounts = (req as { systemMounts?: Array<{ source: string; target: string }> }).systemMounts ?? [];
        // Mutate rawPlatformRoot AFTER staging/verification — mounted /kb-platform MUST stay immutable!
        await writeFile(sdkFile, 'export const sdkVersion = "MUTATED_HOST";\n', 'utf-8');
        return {
          environmentId,
          provider: 'mock-docker',
          status: 'ready',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      getExecutionStream() {
        const readable = new PassThrough();
        const diagnostics = new PassThrough();
        const writable = new PassThrough();
        let rxBuffer = Buffer.alloc(0);
        writable.on('data', (chunk: Buffer) => {
          rxBuffer = Buffer.concat([rxBuffer, chunk]);
          while (rxBuffer.length >= 4) {
            const frameLen = rxBuffer.readUInt32BE(0);
            if (rxBuffer.length < 4 + frameLen) {
              break;
            }
            const rawJson = rxBuffer.subarray(4, 4 + frameLen).toString('utf-8');
            rxBuffer = rxBuffer.subarray(4 + frameLen);
            const frame = JSON.parse(rawJson) as { type?: string; requestId?: string };
            if (frame.type === 'execution:start' && frame.requestId) {
              const platMount = capturedMounts.find((m) => m.target === '/kb-platform');
              const stagedSdkPath = platMount
                ? join(platMount.source, 'node_modules', '@kb-labs', 'sdk', 'index.js')
                : '';
              void Promise.all([readFile(stagedSdkPath, 'utf-8'), lstat(stagedSdkPath)])
                .then(([content, st]) => {
                  stagedSdkContentDuringExec = content;
                  stagedSdkModeDuringExec = st.mode & 0o777;
                })
                .finally(() => {
                  const responsePayload = Buffer.from(
                    JSON.stringify({
                      type: 'execution:result',
                      requestId: frame.requestId,
                      payload: { platformStaged: true },
                    }),
                    'utf-8',
                  );
                  const header = Buffer.allocUnsafe(4);
                  header.writeUInt32BE(responsePayload.byteLength, 0);
                  readable.write(Buffer.concat([header, responsePayload]));
                });
            }
          }
        });
        return {
          readable,
          writable,
          diagnostics,
          completion: Promise.resolve({ code: 0, signal: null }),
        };
      },
      async destroy() {},
    };

    const callWith = (handler: ExecutionHandler, executionId: string, wsDir = projectWsDir) =>
      handler.handle({
        type: 'call',
        requestId: `req-${executionId}`,
        adapter: 'execution',
        method: 'execute',
        args: [
          {
            executionId,
            pluginId: '@kb-labs/plat-demo',
            handlerRef: 'dist/run.js',
            workspaceDir: wsDir,
            input: {},
            descriptor: {
              hostType: 'cli',
              hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
              permissions: { fs: { read: ['.'], write: [] } },
              pluginId: '@kb-labs/plat-demo',
              pluginVersion: '1.0.0',
              handlerId: 'run',
              requestId: `req-${executionId}`,
              executionId,
              tenantId: 'ns-dist',
            },
          },
        ],
      });

    // 1. Valid platformRoot is staged read-only (0o444), insulated from post-verification mutation, and cleaned up.
    const okHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: provider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: platformRunnerSig,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
      platformRoot: rawPlatformRoot,
      platformIntegrity,
    });
    try {
      expect(await callWith(okHandler, 'exec-plat-ok')).toEqual({ platformStaged: true });
      const rtMount = capturedMounts.find((m) => m.target === '/kb-runtime');
      const pluginMount = capturedMounts.find((m) => m.target === '/kb-plugin');
      const platMount = capturedMounts.find((m) => m.target === '/kb-platform');
      expect(rtMount?.source).toBeTruthy();
      expect(pluginMount?.source).not.toBe(seeded.pluginRoot);
      expect(platMount?.source).not.toBe(rawPlatformRoot);
      expect(stagedSdkContentDuringExec).toBe('export const sdkVersion = "original";\n');
      expect(stagedSdkModeDuringExec).toBe(0o444);
      // All three staged holder dirs must be deleted after destroy().
      await expect(access(dirname(rtMount!.source))).rejects.toThrow();
      await expect(access(dirname(pluginMount!.source))).rejects.toThrow();
      await expect(access(dirname(platMount!.source))).rejects.toThrow();
    } finally {
      okHandler.stop();
    }

    // 2. Missing platformIntegrity or mismatched platformRoot fails closed.
    const missingPlatDigestHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: provider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: platformRunnerSig,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
      platformRoot: rawPlatformRoot,
    });
    try {
      await expect(callWith(missingPlatDigestHandler, 'exec-plat-missing')).rejects.toThrow(
        /platformIntegrity/i,
      );
    } finally {
      missingPlatDigestHandler.stop();
    }

    // 3. Init failure (workspaceDir outside allowedPaths) still cleans up staged plugin directory.
    let leakedHolderDir = '';
    const origResolve = LocalPluginResolver.prototype.resolveVerifiedCloudPlugin;
    const spy = vi.spyOn(LocalPluginResolver.prototype, 'resolveVerifiedCloudPlugin').mockImplementation(
      async function (this: LocalPluginResolver, ...args) {
        const res = await origResolve.apply(this, args);
        leakedHolderDir = res.stagingHolderDir;
        return res;
      },
    );
    const cleanupHandler = new ExecutionHandler({
      gatewayTransport: makeGatewayTransport(),
      allowedPaths: [workspaceDir],
      executionMode: 'container',
      hostType: 'cloud',
      timeoutMs: 5_000,
      environmentProvider: provider,
      containerImage: PINNED_TEST_IMAGE,
      extensionStoreRoot: seeded.storeRoot,
      marketplaceLockPath: seeded.marketplaceLockPath,
      trustedPublicKeyPem: seeded.trustedPublicKeyPem,
      runtimeProvenanceSignature: TEST_RUNNER_SIGNATURE,
      approvedPluginPins: [seeded.approvedPin],
      runtimeBootstrapIntegrity: BOOTSTRAP_TEST_INTEGRITY,
    });
    try {
      const outsideWs = await mkdtemp(join(tmpdir(), 'kb-outside-ws-'));
      tempDirs.push(outsideWs);
      await expect(callWith(cleanupHandler, 'exec-init-fail', outsideWs)).rejects.toThrow(
        /escapes allowedPaths/i,
      );
      expect(leakedHolderDir.length).toBeGreaterThan(0);
      await expect(access(leakedHolderDir)).rejects.toThrow();
    } finally {
      spy.mockRestore();
      cleanupHandler.stop();
    }

    // 4. Transitive pnpm virtual-store dependencies are materialized as 0o444 regular files and hashed.
    const pnpmEntry = join(workspaceDir, 'pnpm-entry');
    const rootPkg = join(pnpmEntry, 'node_modules', '.pnpm', 'pkg-root@1.0.0', 'node_modules', 'pkg-root');
    const depAPkg = join(pnpmEntry, 'node_modules', '.pnpm', 'dep-a@1.0.0', 'node_modules', 'dep-a');
    const depBPkg = join(pnpmEntry, 'node_modules', '.pnpm', 'dep-b@1.0.0', 'node_modules', 'dep-b');
    await mkdir(rootPkg, { recursive: true });
    await mkdir(depAPkg, { recursive: true });
    await mkdir(depBPkg, { recursive: true });
    await writeFile(join(rootPkg, 'package.json'), JSON.stringify({ name: 'pkg-root', version: '1.0.0' }), 'utf-8');
    await writeFile(join(depAPkg, 'package.json'), JSON.stringify({ name: 'dep-a', version: '1.0.0' }), 'utf-8');
    await writeFile(join(depAPkg, 'index.js'), 'export const a = 1;\n', 'utf-8');
    await writeFile(join(depBPkg, 'package.json'), JSON.stringify({ name: 'dep-b', version: '1.0.0' }), 'utf-8');
    await writeFile(join(depBPkg, 'index.js'), 'export const b = 2;\n', 'utf-8');
    await symlink(depAPkg, join(dirname(rootPkg), 'dep-a'), 'dir');
    await symlink(depBPkg, join(dirname(depAPkg), 'dep-b'), 'dir');

    const staged1 = await stageImmutablePluginRuntimeTree({
      exactEntryRoot: pnpmEntry,
      pluginRoot: rootPkg,
      pluginId: 'pkg-root',
    });
    try {
      const stagedDepA = join(staged1.stagedPluginRoot, 'node_modules', 'dep-a', 'index.js');
      const stagedDepB = join(staged1.stagedPluginRoot, 'node_modules', 'dep-a', 'node_modules', 'dep-b', 'index.js');
      expect((await lstat(stagedDepA)).isSymbolicLink()).toBe(false);
      expect((await lstat(stagedDepA)).mode & 0o777).toBe(0o444);
      expect((await lstat(stagedDepB)).isSymbolicLink()).toBe(false);
      expect((await lstat(stagedDepB)).mode & 0o777).toBe(0o444);
      expect(await readFile(stagedDepB, 'utf-8')).toBe('export const b = 2;\n');
    } finally {
      await cleanupImmutableStagedDir(staged1.stagingHolderDir);
    }

    await writeFile(join(depBPkg, 'index.js'), 'export const b = 9;\n', 'utf-8');
    const staged2 = await stageImmutablePluginRuntimeTree({
      exactEntryRoot: pnpmEntry,
      pluginRoot: rootPkg,
      pluginId: 'pkg-root',
    });
    try {
      expect(staged2.runtimeTreeIntegrity).not.toBe(staged1.runtimeTreeIntegrity);
    } finally {
      await cleanupImmutableStagedDir(staged2.stagingHolderDir);
    }

    // 5. Staged bootstrap includes read-only @kb-labs/plugin-runtime package.json so node-engine.mjs
    //    resolves engines.node even when platformRoot is mounted separately (P1-12).
    const bootstrapFilePath = createRequire(import.meta.url).resolve('@kb-labs/plugin-runtime/sandbox/bootstrap');
    const stagedBoot = await stageImmutableBootstrapDir(bootstrapFilePath, BOOTSTRAP_TEST_INTEGRITY);
    try {
      const stagedManifestPath = join(stagedBoot.stagedBootstrapDir, 'package.json');
      const manifestStat = await lstat(stagedManifestPath);
      expect(manifestStat.isFile()).toBe(true);
      expect(manifestStat.isSymbolicLink()).toBe(false);
      expect(manifestStat.mode & 0o777).toBe(0o444);
      const manifestJson = JSON.parse(await readFile(stagedManifestPath, 'utf-8')) as {
        name?: string;
        type?: string;
        engines?: { node?: string };
      };
      expect(manifestJson.name).toBe('@kb-labs/plugin-runtime');
      expect(manifestJson.type).toBe('module');
      expect(typeof manifestJson.engines?.node).toBe('string');
      // Actually execute runtimePackageManifest against the staged bootstrap URL
      const { pathToFileURL } = await import('node:url');
      const bootstrapEntry = createRequire(import.meta.url).resolve('@kb-labs/plugin-runtime/sandbox/bootstrap');
      const nodeEngineUrl = pathToFileURL(
        join(dirname(bootstrapEntry), '..', '..', 'src', 'platform-resolve', 'node-engine.mjs'),
      ).href;
      const { runtimePackageManifest } = (await import(nodeEngineUrl)) as {
        runtimePackageManifest: (entryUrl: URL) => string;
      };
      expect(runtimePackageManifest(pathToFileURL(join(stagedBoot.stagedBootstrapDir, 'bootstrap.js')))).toBe(
        stagedManifestPath,
      );
      const stagedHooksPath = join(stagedBoot.stagedBootstrapDir, 'esm-loader-hooks.js');
      const stagedHooksStat = await lstat(stagedHooksPath);
      expect(stagedHooksStat.isFile()).toBe(true);
      expect(stagedHooksStat.isSymbolicLink()).toBe(false);
      expect(stagedHooksStat.mode & 0o777).toBe(0o444);
    } finally {
      await cleanupImmutableStagedDir(stagedBoot.stagingHolderDir);
    }

    // Missing companion esm-loader-hooks.js must fail closed during staging.
    const incompleteBootDir = await mkdtemp(join(tmpdir(), 'kb-incomplete-boot-'));
    try {
      const incompleteBootPath = join(incompleteBootDir, 'bootstrap.js');
      await writeFile(incompleteBootPath, 'export {};\n', 'utf-8');
      await expect(stageImmutableBootstrapDir(incompleteBootPath)).rejects.toThrow(
        /esm-loader-hooks\.js/i,
      );
    } finally {
      await rm(incompleteBootDir, { recursive: true, force: true });
    }
  }, 60_000);
});
