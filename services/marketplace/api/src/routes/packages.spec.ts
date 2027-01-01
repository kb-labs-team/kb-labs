import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { ILogger, IContextLogger } from '@kb-labs/core-platform';
import { createContextLogger } from '@kb-labs/core-platform';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { PackageSource, MarketplaceSource, ResolvedPackage, InstalledPackage } from '@kb-labs/marketplace-contracts';
import { MarketplaceInstallRollbackError, MarketplaceService, MarketplaceVersionError } from '@kb-labs/marketplace-core';
import { NpmPackageSource, PackageInstallError, RegistryPackageSource } from '@kb-labs/marketplace-npm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../server.js';

const internalSecret = 'marketplace-route-internal-secret';
const platformAdminHeaders = forwardedIdentityHeaders({
  type: 'user',
  userId: 'admin-1',
  namespaceId: 'tenant-1',
  tier: 'pro',
  permissions: ['platform-settings:write'],
}, internalSecret);

type MarketplaceServer = Awaited<ReturnType<typeof createServer>>;
interface InjectOptions {
  method: 'POST';
  url: string;
  headers?: Record<string, string | string[] | undefined>;
  payload?: object | string | Buffer;
}

function injectAsPlatformAdmin(server: MarketplaceServer, options: InjectOptions) {
  return server.inject({
    ...options,
    headers: { ...platformAdminHeaders, ...options.headers },
  });
}

function makeMarketplaceService(options: { platformRoot: string; logger: ILogger; source: PackageSource; notFound?: boolean }): MarketplaceService {
  const { withShareToken: _withShareToken, ...base } = options.source;
  const source: MarketplaceSource = {
    ...base,
    kind: 'npm',
    resolve: spec => options.source.resolve(spec),
    install: (pkg, root, installOptions) => options.source.install(pkg, root, installOptions),
    commitInstall: (packageId, root) => options.source.commitInstall(packageId, root),
    rollbackInstall: (packageId, root) => options.source.rollbackInstall(packageId, root),
    remove: (packageId, root) => options.source.remove(packageId, root),
    async resolveIdentity(identity) {
      if (options.notFound) { return { status: 'not-found-unowned' }; }
      return { status: 'found', package: await options.source.resolve(identity) };
    },
  };
  return new MarketplaceService({ platformRoot: options.platformRoot, logger: options.logger, sources: [source], resolveSelectedAdapterSlot: async () => null });
}

interface CapturedLog {
  message: string;
  error?: Error;
  fields?: Record<string, unknown>;
}

function makeContextLogger(): { logger: IContextLogger; errors: CapturedLog[] } {
  const errors: CapturedLog[] = [];
  const base: ILogger = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message, error, fields) => { errors.push({ message, error, fields }); },
    fatal: () => undefined,
    flush: async () => {},
    child: () => base,
  };
  return {
    logger: createContextLogger(base, {
      applicationId: 'marketplace-api-test',
      serviceId: 'marketplace',
      instanceId: 'test',
      layer: 'service',
    }),
    errors,
  };
}

function createFailingSource(failure: Error, throwsDuringResolve: boolean): PackageSource {
  return {
    async resolve(): Promise<ResolvedPackage> {
      if (throwsDuringResolve) { throw failure; }
      return {
        id: '@kb-labs/test-adapter',
        version: '1.0.0',
        integrity: '',
        source: 'marketplace',
        primaryKind: 'adapter',
      };
    },
    async install(pkg): Promise<InstalledPackage> {
      if (!throwsDuringResolve) { throw failure; }
      return { id: pkg.id, version: pkg.version, packageRoot: '/unused', integrity: '' };
    },
    async remove(): Promise<void> {},
    async commitInstall() {},
    async rollbackInstall() {},
  };
}

describe('Marketplace API error boundary', () => {
  const servers: Array<Awaited<ReturnType<typeof createServer>>> = [];
  const httpServers: Array<ReturnType<typeof createHttpServer>> = [];
  const roots: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await Promise.all(servers.splice(0).map(server => server.close()));
    await Promise.all(httpServers.splice(0).map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
    })));
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  beforeEach(() => vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret));

  // case: S-338.5
  it('denies platform writes to a Gateway member without platform settings permission', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-platform-write-auth-'));
    roots.push(root);
    const { logger } = makeContextLogger();
    const resolve = vi.fn(async () => ({
      id: '@kb-labs/test-adapter', version: '1.0.0', integrity: '',
      source: 'marketplace' as const, primaryKind: 'adapter' as const,
    }));
    const install = vi.fn(async () => ({
      id: '@kb-labs/test-adapter', version: '1.0.0', packageRoot: root, integrity: '',
    }));
    const service = makeMarketplaceService({
      platformRoot: root,
      logger,
      source: {
        resolve,
        install,
        remove: async () => undefined,
        commitInstall: async () => undefined,
        rollbackInstall: async () => undefined,
      },
    });
    const server = await createServer({ service, logger });
    servers.push(server);
    const headers = forwardedIdentityHeaders({
      type: 'user',
      userId: 'member-1',
      namespaceId: 'tenant-1',
      tier: 'pro',
      permissions: ['packages:read'],
    }, internalSecret);

    const adapterInstall = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/adapters/install',
      headers,
      payload: { spec: '@kb-labs/test-adapter@1.0.0' },
    });
    const genericPlatformWrites = await Promise.all([
      injectAsPlatformAdmin(server, { method: 'POST', url: '/api/v1/marketplace/packages/install', headers, payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' } }),
      injectAsPlatformAdmin(server, { method: 'POST', url: '/api/v1/marketplace/packages/uninstall', headers, payload: { packageIds: ['@kb-labs/test-adapter'], scope: 'platform' } }),
      injectAsPlatformAdmin(server, { method: 'POST', url: '/api/v1/marketplace/packages/enable', headers, payload: { packageId: '@kb-labs/test-adapter', scope: 'platform' } }),
      injectAsPlatformAdmin(server, { method: 'POST', url: '/api/v1/marketplace/packages/disable', headers, payload: { packageId: '@kb-labs/test-adapter', scope: 'platform' } }),
      injectAsPlatformAdmin(server, { method: 'POST', url: '/api/v1/marketplace/packages/update', headers, payload: { packageIds: ['@kb-labs/test-adapter'], scope: 'platform' } }),
      injectAsPlatformAdmin(server, { method: 'POST', url: '/api/v1/marketplace/packages/link', headers, payload: { path: root, scope: 'platform' } }),
      injectAsPlatformAdmin(server, { method: 'POST', url: '/api/v1/marketplace/packages/unlink', headers, payload: { packageId: '@kb-labs/test-adapter', scope: 'platform' } }),
    ]);

    for (const response of [adapterInstall, ...genericPlatformWrites]) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });

  // case: S-338.1, S-338.2, S-338.3
  it('serves Registry catalog projections and installs an adapter through the fixed platform route', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-registry-catalog-route-'));
    roots.push(root);
    const { logger } = makeContextLogger();
    const source = createFailingSource(new Error('catalog route should not use generic source install'), true);
    const genericInstall = vi.spyOn(source, 'install');
    const service = makeMarketplaceService({ platformRoot: root, logger, source });
    const summary = {
      handle: 'adapter-author', name: '@vendor/cache', fullName: 'adapter-author/@vendor/cache',
      version: '1.2.0', primaryKind: 'adapter',
    };
    const detail = {
      handle: 'adapter-author', authorHandle: 'adapter-author', name: '@vendor/cache', primaryKind: 'adapter',
      meta: { name: '@vendor/cache', identity: '@kb-labs/adapters-cache', version: '1.2.0' },
      versions: [{ version: '1.2.0', publishedAt: '2026-01-01T00:00:00Z', integrity: 'sha256-test', primaryKind: 'adapter', meta: {
        name: '@vendor/cache', identity: '@kb-labs/adapters-cache', version: '1.2.0',
      } }],
    };
    vi.spyOn(service, 'registryCatalogStatus').mockReturnValue({ configured: true, trustedInstallAvailable: true });
    vi.spyOn(service, 'listRegistryCatalogPackages').mockResolvedValue([summary]);
    vi.spyOn(service, 'getRegistryCatalogPackage').mockResolvedValueOnce(detail).mockResolvedValueOnce(null);
    const installAdapter = vi.spyOn(service, 'installAdapter').mockResolvedValue({ installed: [], warnings: [], scope: 'platform' });
    const server = await createServer({ service, logger });
    servers.push(server);

    const status = await server.inject({ method: 'GET', url: '/api/v1/marketplace/registry/catalog/status' });
    const packages = await server.inject({ method: 'GET', url: '/api/v1/marketplace/registry/catalog/packages?q=adapter' });
    const publicDetail = await server.inject({ method: 'GET', url: '/api/v1/marketplace/registry/catalog/packages/adapter-author/%40vendor%2Fcache' });
    const privateDetail = await server.inject({ method: 'GET', url: '/api/v1/marketplace/registry/catalog/packages/private-author/hidden' });
    const installed = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/adapters/install',
      payload: { spec: '@kb-labs/adapters-cache@1.2.0' },
    });

    expect(status.json()).toEqual({ configured: true, trustedInstallAvailable: true });
    expect(packages.json()).toEqual([summary]);
    expect(publicDetail.json()).toEqual(detail);
    expect(privateDetail.statusCode).toBe(404);
    expect(privateDetail.json()).toMatchObject({ ok: false, error: { code: 'KB_PLUGIN_NOT_FOUND' } });
    expect(installAdapter).toHaveBeenCalledWith('@kb-labs/adapters-cache@1.2.0');
    expect(installed.statusCode).toBe(201);
    expect(installed.json()).toMatchObject({ ok: true, data: { scope: 'platform' } });
    expect(genericInstall).not.toHaveBeenCalled();
  });

  // case: S-342.13
  it('returns HTTP 200 unconfigured responses for catalog status and list when only an npm source is configured', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-npm-only-catalog-'));
    roots.push(root);
    const { logger } = makeContextLogger();
    const service = makeMarketplaceService({
      platformRoot: root,
      logger,
      source: createFailingSource(new Error('should not install'), true),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const status = await server.inject({ method: 'GET', url: '/api/v1/marketplace/registry/catalog/status' });
    const packages = await server.inject({ method: 'GET', url: '/api/v1/marketplace/registry/catalog/packages' });

    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ configured: false, trustedInstallAvailable: false });
    expect(packages.statusCode).toBe(200);
    expect(packages.json()).toEqual({ packages: [], configured: false });
  });

  // case: S-342.13
  it('still fails closed with HTTP 400 KB_CONFIG_INVALID when no valid source is configured', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-no-source-catalog-'));
    roots.push(root);
    const { logger } = makeContextLogger();
    const service = new MarketplaceService({
      platformRoot: root,
      logger,
      sources: [],
      resolveSelectedAdapterSlot: async () => null,
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const packages = await server.inject({ method: 'GET', url: '/api/v1/marketplace/registry/catalog/packages' });

    expect(packages.statusCode).toBe(400);
    expect(packages.json()).toMatchObject({ ok: false, error: { code: 'KB_CONFIG_INVALID' } });
  });

  // case: S-051.2
  it('keeps Marketplace plugin-not-found and logs source outcomes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-not-found-'));
    roots.push(root);
    const { logger, errors } = makeContextLogger();
    const service = makeMarketplaceService({
      platformRoot: root,
      logger,
      source: createFailingSource(new Error('source must not install'), true),
      notFound: true,
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['journey-not-published'], scope: 'platform' },
    });
    const result = response.json();
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_PLUGIN_NOT_FOUND',
        cause: 'npm: not-found-unowned',
      },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.fields).toMatchObject({
      errorCode: 'KB_PLUGIN_NOT_FOUND',
      cause: 'npm: not-found-unowned',
    });
  });

  // case: S-054.14
  it('returns a catalogued pin refusal through the shared UX envelope', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-pins-'));
    roots.push(root);
    const registry = createHttpServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': { kb: { adapter: {} } } },
      }));
    });
    httpServers.push(registry);
    await new Promise<void>(resolve => {
      registry.listen(0, '127.0.0.1', () => resolve());
    });
    const address = registry.address();
    if (!address || typeof address === 'string') { throw new Error('local registry did not bind'); }

    await mkdir(path.join(root, '.kb', 'v2'), { recursive: true });
    await writeFile(path.join(root, '.kb', 'v2', 'receipt.json'), JSON.stringify({ plan: { artifacts: [{
      package: '@kb-labs/core-platform',
      sha256: 'a'.repeat(64),
      tarball: 'core-platform.tgz',
      kind: 'package',
    }] } }));
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'overrides:\n  unrelated: 1.0.0\n');

    const { logger, errors } = makeContextLogger();
    const service = makeMarketplaceService({
      platformRoot: root,
      logger,
      source: new NpmPackageSource({ registryUrl: `http://127.0.0.1:${address.port}` }),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode, `${JSON.stringify(result)}; error=${errors[0]?.error?.stack}`).toBe(409);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING',
        message: "The installed platform is missing kb-create's sealed artifact overrides. No package was installed.",
        correlationId: expect.any(String),
        hint: expect.stringContaining('kb-create update --platform-root'),
      },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.fields).toMatchObject({ requestId: correlationId, errorCode: 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING' });
  });

  it('renders Registry authentication failure through the error catalogue', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-registry-auth-'));
    roots.push(root);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    const { logger } = makeContextLogger();
    const registry = new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'configured-key' });
    const service = new MarketplaceService({
      platformRoot: root,
      logger,
      sources: [{
        kind: 'registry',
        resolveIdentity: registry.resolveIdentity.bind(registry),
        resolve: registry.resolve.bind(registry),
        install: registry.install.bind(registry),
        commitInstall: registry.commitInstall.bind(registry),
        rollbackInstall: registry.rollbackInstall.bind(registry),
        remove: registry.remove.bind(registry),
      }],
      resolveSelectedAdapterSlot: async () => null,
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST', url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/private'], scope: 'platform' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_AUTH_FAILED',
        details: { package: '@kb-labs/private', scope: 'platform' },
        hint: expect.stringContaining('kb marketplace install @kb-labs/private --scope platform'),
      },
    });
  });

  // case: S-220.1
  it('returns a concise install cause without exposing package-manager output', async () => {
    const { logger, errors } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED',
      '@kb-labs/test-adapter@1.0.0',
      'pnpm add @kb-labs/test-adapter@1.0.0 failed (RELEASE_TOO_FRESH).',
    );
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode).toBe(422);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_INSTALL_FAILED',
        correlationId: expect.any(String),
        details: { package: '@kb-labs/test-adapter@1.0.0', scope: 'platform' },
        hint: expect.stringContaining('kb marketplace install @kb-labs/test-adapter@1.0.0 --scope platform'),
      },
    });
    expect(result.error?.message).not.toContain('{sourceName}');
    expect(result.error?.message).toContain('through npm.');
    expect(result.error?.cause).toBe('Package manager operation failed (INSTALL_FAILED).');
    expect(response.body).not.toContain('ERR_PNPM_NO_MATURE_MATCHING_VERSION');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error?.message).toBe('pnpm add @kb-labs/test-adapter@1.0.0 failed (RELEASE_TOO_FRESH).');
    expect(errors[0]?.fields).toMatchObject({
      requestId: correlationId,
      errorCode: 'KB_MARKETPLACE_INSTALL_FAILED',
      cause: expect.stringContaining('failed (INSTALL_FAILED)'),
    });
  });

  // case: S-054.26, S-220.12
  it('reports safe install and recovery codes without exposing underlying errors', async () => {
    const { logger, errors } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED',
      '@kb-labs/test-adapter@1.0.0',
      'Marketplace install failed (INTEGRITY_MISMATCH); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).',
    );
    Object.assign(packageManagerError, {
      primaryFailureCode: 'INTEGRITY_MISMATCH',
      recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED',
      packageManagerDiagnostics: [
        { operation: 'pnpm.add', stream: 'stderr', exitCode: 1,
          output: 'ERR_PNPM_NO_OFFLINE_META: sentinel-secret /private/var/private-root authorization=hidden ERR_PNPM_FAKE_CANARY_123' },
        { operation: 'pnpm.add', stream: 'stdout', exitCode: 1,
          output: 'ERR_PNPM_TARBALL_INTEGRITY_FAILED: token=private-token' },
      ],
    });
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode).toBe(422);
    expect(result.error).toMatchObject({
      code: 'KB_MARKETPLACE_INSTALL_FAILED',
      cause: expect.stringContaining('INTEGRITY_MISMATCH'),
      details: { packageManagerDiagnostic: 'ERR_PNPM_NO_OFFLINE_META' },
      correlationId: expect.any(String),
    });
    expect(result.error?.cause).toContain('PNPM_OFFLINE_RECONCILE_FAILED');
    expect(JSON.stringify(result)).not.toContain('sentinel-secret');
    expect(JSON.stringify(result)).not.toContain('private-token');
    expect(JSON.stringify(result)).not.toContain('private-root');
    expect(JSON.stringify(result)).not.toContain('authorization=hidden');
    expect(JSON.stringify(result)).not.toContain('ERR_PNPM_FAKE_CANARY_123');
    expect(JSON.stringify(result)).not.toContain(tmpdir());
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error?.message).toBe('Marketplace package-manager operation failed.');
    expect(errors[0]?.fields).toMatchObject({
      requestId: correlationId,
      errorCode: 'KB_MARKETPLACE_INSTALL_FAILED',
      primaryInstallFailureCode: 'INTEGRITY_MISMATCH',
      packageManagerRecoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED',
    });
    expect(JSON.stringify(errors[0])).not.toContain('sentinel-secret');
    expect(JSON.stringify(errors[0])).not.toContain(tmpdir());
  });

  // case: S-054.26
  it('projects allowlisted pnpm ENOENT syscall and path category into the install envelope', async () => {
    const { logger, errors } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED',
      '@kb-labs/test-adapter@1.0.0',
      'Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).',
      undefined,
      [{ operation: 'pnpm.install-repair', stream: 'stderr', exitCode: 1, output: 'ERR_PNPM_NO_OFFLINE_META' }],
      { primaryFailureCode: 'INSTALL_FAILED', recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED' },
    );
    Object.assign(packageManagerError, {
      packageManagerStage: 'pnpm-add', packageManagerErrno: 'ENOENT',
      packageManagerSyscall: 'scandir', packageManagerPathCategory: 'store',
    });
    const service = makeMarketplaceService({
      platformRoot: tmpdir(), logger, source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST', url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().error).toMatchObject({
      code: 'KB_MARKETPLACE_INSTALL_FAILED',
      cause: expect.stringContaining('PNPM_OFFLINE_RECONCILE_FAILED'),
      details: {
        packageManagerDiagnostic: 'ERR_PNPM_NO_OFFLINE_META',
        packageManagerStage: 'pnpm-add',
        packageManagerErrno: 'ENOENT',
        packageManagerSyscall: 'scandir',
        packageManagerPathCategory: 'store',
      },
    });
    expect(errors[0]?.fields).toMatchObject({
      primaryInstallFailureCode: 'INSTALL_FAILED',
      packageManagerRecoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED',
      packageManagerStage: 'pnpm-add',
      packageManagerErrno: 'ENOENT',
      packageManagerSyscall: 'scandir',
      packageManagerPathCategory: 'store',
    });
    expect(response.body).not.toContain(tmpdir());
  });

  // case: S-054.26
  it('projects the typed pnpm-add stage when add and offline repair both fail', async () => {
    const { logger } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED', '@kb-labs/test-adapter@1.0.0',
      'Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).',
      undefined,
      [{ operation: 'pnpm.add', stream: 'none', exitCode: 1, output: 'No recognized pnpm error code' }],
      { primaryFailureCode: 'INSTALL_FAILED', recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED' },
      { packageManagerStage: 'pnpm-add' },
    );
    const service = makeMarketplaceService({
      platformRoot: tmpdir(), logger, source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST', url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().error).toMatchObject({
      code: 'KB_MARKETPLACE_INSTALL_FAILED',
      details: { packageManagerStage: 'pnpm-add' },
    });
    expect(response.body).not.toContain(tmpdir());
  });

  // case: S-054.26
  it('keeps safe post-add stage on the catalogued integrity-mismatch branch', async () => {
    const { logger } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INTEGRITY_MISMATCH', '@kb-labs/test-adapter@1.0.0', 'Marketplace install failed (INTEGRITY_MISMATCH).',
    );
    Object.assign(packageManagerError, {
      packageManagerStage: 'post-add-integrity-check', packageManagerErrno: 'EIO',
    });
    const service = makeMarketplaceService({
      platformRoot: tmpdir(), logger, source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST', url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatchObject({
      code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH',
      details: {
        packageManagerStage: 'post-add-integrity-check',
        packageManagerErrno: 'EIO',
      },
    });
    expect(response.body).not.toContain(tmpdir());
  });

  // case: S-054.26
  it('omits post-add stage and errno values outside the allowlist', async () => {
    const { logger } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED', '@kb-labs/test-adapter@1.0.0', 'Marketplace install failed.',
    );
    Object.assign(packageManagerError, {
      packageManagerStage: 'post-add-secret /private/path', packageManagerErrno: 'EFAKE token=private',
      packageManagerSyscall: 'open /private/path', packageManagerPathCategory: 'store token=private',
    });
    const service = makeMarketplaceService({
      platformRoot: tmpdir(), logger, source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST', url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().error?.code).toBe('KB_MARKETPLACE_INSTALL_FAILED');
    expect(response.body).not.toContain('post-add-secret');
    expect(response.body).not.toContain('/private/path');
    expect(response.body).not.toContain('EFAKE');
    expect(response.body).not.toContain('token=private');
    expect(response.body).not.toContain('packageManagerSyscall');
    expect(response.body).not.toContain('packageManagerPathCategory');
  });

  // case: S-220.1
  it('returns only the allowlisted pnpm repair code in the public error envelope', async () => {
    const { logger, errors } = makeContextLogger();
    logger.registerSensitiveValues(['npm-repair-secret', 'registry-password', 'url-secret']);
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED',
      '@kb-labs/test-adapter@1.0.0',
      'Marketplace could not restore package-manager state after installing @kb-labs/test-adapter@1.0.0. Retry after running pnpm install --offline.',
    );
    Object.assign(packageManagerError, {
      packageManagerDiagnostics: [{
        operation: 'pnpm.install-repair',
        stream: 'stderr',
        exitCode: 1,
        output: 'ERR_PNPM_LOCKFILE_CONFIG_MISMATCH: token=npm-repair-secret https://registry-password:registry-password@registry.test/?_authToken=url-secret ERR_PNPM_FAKE_CANARY_123',
        sensitiveMetadata: 'ERR_PNPM_FAKE_CANARY_123',
      }],
    });
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });
    const result = response.json();

    expect(response.statusCode).toBe(422);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_INSTALL_FAILED',
        cause: 'Package manager operation failed (INSTALL_FAILED).',
        details: {
          package: '@kb-labs/test-adapter@1.0.0',
          scope: 'platform',
          source: 'npm',
          packageManagerDiagnostic: 'ERR_PNPM_LOCKFILE_CONFIG_MISMATCH',
        },
      },
    });
    expect(response.body).not.toContain('npm-repair-secret');
    expect(response.body).not.toContain('url-secret');
    expect(response.body).not.toContain('registry-password');
    expect(errors).toHaveLength(1);
    const diagnostics = errors[0]?.fields?.packageManagerDiagnostics as Array<{ output: string }> | undefined;
    expect(diagnostics?.[0]?.output).toBe('ERR_PNPM_LOCKFILE_CONFIG_MISMATCH');
    expect(JSON.stringify(diagnostics)).not.toContain('ERR_PNPM_FAKE_CANARY_123');
    expect(errors[0]?.error?.message).toBe('Marketplace package-manager operation failed.');
    expect(JSON.stringify(errors[0]?.error)).not.toContain('ERR_PNPM_FAKE_CANARY_123');
    expect(JSON.stringify(errors[0]?.error)).not.toContain('npm-repair-secret');
    expect(JSON.stringify(errors[0])).not.toContain('npm-repair-secret');
    expect(JSON.stringify(errors[0])).not.toContain('url-secret');
    expect(JSON.stringify(errors[0])).not.toContain('registry-password');
  });

  // case: S-054.26
  it('preserves an allowlisted unknown-code cause classification without its pnpm text', async () => {
    const { logger, errors } = makeContextLogger();
    logger.registerSensitiveValues(['child-env-secret', 'registry-url-secret']);
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED',
      '@kb-labs/adapters-sqlite@1.0.0',
      'Marketplace package-manager operation failed.',
    );
    Object.assign(packageManagerError, {
      packageManagerDiagnostics: [{
        operation: 'pnpm.add', stream: 'stderr', exitCode: 1,
        output: 'PNPM_OBSERVED_ECONNRESET token=child-env-secret https://user:registry-url-secret@registry.invalid/?_authToken=child-env-secret',
      }],
    });
    const service = makeMarketplaceService({
      platformRoot: tmpdir(), logger, source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST', url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/adapters-sqlite'], scope: 'platform' },
    });

    expect(response.json().error?.details?.packageManagerDiagnostic).toBe('PNPM_OBSERVED_ECONNRESET');
    expect(response.body).not.toContain('child-env-secret');
    expect(response.body).not.toContain('registry-url-secret');
    expect(errors[0]?.fields?.packageManagerDiagnostics).toMatchObject([{
      operation: 'pnpm.add', stream: 'stderr', exitCode: 1, output: 'PNPM_OBSERVED_ECONNRESET',
    }]);
    expect(JSON.stringify(errors[0])).not.toContain('child-env-secret');
    expect(JSON.stringify(errors[0])).not.toContain('registry-url-secret');
  });

  // case: S-220.1
  it('finds package-manager diagnostics nested inside Marketplace rollback causes', async () => {
    const { logger, errors } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED',
      '@kb-labs/test-adapter@1.0.0',
      'pnpm install repair failed for @kb-labs/test-adapter.',
      { cause: new Error('Package-manager command failed (exit 1).') },
    );
    Object.assign(packageManagerError, {
      packageManagerDiagnostics: [{ operation: 'pnpm.install-repair', stream: 'stdout', exitCode: 1, output: 'ERR_PNPM_NO_OFFLINE_META: token=[REDACTED] ERR_PNPM_FAKE_CANARY_123' }],
    });
    const rollbackError = new MarketplaceInstallRollbackError(
      '@kb-labs/test-adapter', 'platform', 'npm', tmpdir(),
      new Error('package validation failed'), new AggregateError([packageManagerError], 'rollback failed'),
    );
    const service = makeMarketplaceService({
      platformRoot: tmpdir(), logger, source: createFailingSource(rollbackError, true),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST', url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });

    expect(response.body).not.toContain('ERR_PNPM_NO_OFFLINE_META');
    expect(response.json().error?.code).toBe('KB_MARKETPLACE_INSTALL_FAILED');
    expect(errors[0]?.fields?.packageManagerDiagnostics).toMatchObject([{
      operation: 'pnpm.install-repair', stream: 'stdout', output: 'ERR_PNPM_NO_OFFLINE_META',
    }]);
    expect(errors[0]?.error?.message).toBe('Marketplace package-manager operation failed.');
    expect(JSON.stringify(errors[0]?.error)).not.toContain('ERR_PNPM_FAKE_CANARY_123');
  });

  // case: S-054.26
  it('projects safe pnpm ENOENT fields through the Marketplace rollback wrapper', async () => {
    const { logger, errors } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED', '@kb-labs/test-adapter@1.0.0', 'pnpm add failed.',
    );
    Object.assign(packageManagerError, {
      packageManagerStage: 'pnpm-add', packageManagerErrno: 'ENOENT',
      packageManagerSyscall: 'open', packageManagerPathCategory: 'store',
      packageManagerDiagnostics: [{ operation: 'pnpm.add', stream: 'stderr', exitCode: 1, output: 'PNPM_OBSERVED_ERRNO_ENOENT', syscall: 'open', pathCategory: 'store' }],
    });
    const rollbackError = new MarketplaceInstallRollbackError(
      '@kb-labs/test-adapter', 'platform', 'npm', tmpdir(),
      new Error('pnpm add failed'), new AggregateError([packageManagerError], 'rollback failed'),
    );
    const service = makeMarketplaceService({
      platformRoot: tmpdir(), logger, source: createFailingSource(rollbackError, true),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST', url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().error).toMatchObject({
      code: 'KB_MARKETPLACE_INSTALL_FAILED',
      details: {
        packageManagerDiagnostic: 'PNPM_OBSERVED_ERRNO_ENOENT', packageManagerStage: 'pnpm-add',
        packageManagerErrno: 'ENOENT', packageManagerSyscall: 'open', packageManagerPathCategory: 'store',
      },
    });
    expect(errors[0]?.fields).toMatchObject({
      packageManagerStage: 'pnpm-add', packageManagerErrno: 'ENOENT',
      packageManagerSyscall: 'open', packageManagerPathCategory: 'store',
      packageManagerDiagnostics: [{
        operation: 'pnpm.add', stream: 'stderr', output: 'PNPM_OBSERVED_ERRNO_ENOENT', syscall: 'open', pathCategory: 'store',
      }],
    });
    expect(response.body).not.toContain('private-pnpm-path');
  });

  // case: S-220.1
  it('returns a typed freshness refusal without exposing pnpm output', async () => {
    const { logger, errors } = makeContextLogger();
    logger.registerSensitiveValues(['registry-password', 'freshness-token']);
    const packageManagerError = new PackageInstallError(
      'RELEASE_TOO_FRESH',
      '@kb-labs/test-adapter@1.0.0',
      'ERR_PNPM_NO_MATURE_MATCHING_VERSION: package is inside minimumReleaseAge; token=freshness-token',
    );
    Object.assign(packageManagerError, {
      packageManagerDiagnostics: [{
        operation: 'pnpm.add',
        stream: 'stderr',
        exitCode: 1,
        output: 'ERR_PNPM_NO_MATURE_MATCHING_VERSION: package is inside minimumReleaseAge; registry-password; ERR_PNPM_FAKE_CANARY_123',
      }],
    });
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter@1.0.0'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode).toBe(422);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_PACKAGE_TOO_FRESH',
        correlationId: expect.any(String),
        hint: expect.stringContaining('kb marketplace install @kb-labs/test-adapter@1.0.0 --scope platform'),
      },
    });
    expect(response.body).not.toContain('ERR_PNPM_NO_MATURE_MATCHING_VERSION');
    expect(response.body).not.toContain('freshness-token');
    expect(response.body).not.toContain('registry-password');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error?.message).toBe('Marketplace package-manager operation failed.');
    expect(errors[0]?.fields).toMatchObject({
      requestId: correlationId,
      errorCode: 'KB_MARKETPLACE_PACKAGE_TOO_FRESH',
      packageManagerDiagnostics: [{
        operation: 'pnpm.add',
        stream: 'stderr',
        exitCode: 1,
        output: 'ERR_PNPM_NO_MATURE_MATCHING_VERSION',
      }],
    });
    expect(JSON.stringify(errors[0])).not.toContain('registry-password');
    expect(JSON.stringify(errors[0])).not.toContain('freshness-token');
    expect(JSON.stringify(errors[0])).not.toContain('ERR_PNPM_FAKE_CANARY_123');
  });

  // case: S-220.4
  it('returns a catalogued integrity mismatch and retains the cause in logs', async () => {
    const { logger, errors } = makeContextLogger();
    const packageManagerError = new PackageInstallError(
      'INTEGRITY_MISMATCH',
      '@kb-labs/test-adapter@1.0.0',
      'registry tarball integrity differs from the Marketplace pin',
    );
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(packageManagerError, false),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter@1.0.0'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode).toBe(502);
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH', correlationId: expect.any(String) },
    });
    expect(response.body).not.toContain('registry tarball integrity differs');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error?.message).toContain('registry tarball integrity differs');
    expect(errors[0]?.fields).toMatchObject({ requestId: correlationId, errorCode: 'KB_MARKETPLACE_INTEGRITY_MISMATCH' });
  });

  // case: S-220.6
  it('returns an exact reinstall command for a republished installed pin', async () => {
    const { logger, errors } = makeContextLogger();
    const versionError = new MarketplaceVersionError(
      'INTEGRITY_MISMATCH',
      '@kb-labs/test-adapter',
      '1.0.0',
      '1.0.0',
    );
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(versionError, true),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter@1.0.0'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode).toBe(409);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_VERSION_IMMUTABLE',
        message: expect.stringContaining('immutable integrity pin'),
        hint: expect.stringContaining('kb marketplace install @kb-labs/test-adapter@latest --scope platform'),
        correlationId: expect.any(String),
        details: { installedVersion: '1.0.0', requestedVersion: '1.0.0' },
      },
    });
    expect(response.body).not.toContain('MarketplaceVersionError');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error?.message).toContain('immutable integrity pin');
    expect(errors[0]?.fields).toMatchObject({ requestId: correlationId, errorCode: 'KB_MARKETPLACE_VERSION_IMMUTABLE' });
  });

  // case: S-220.7
  it('returns the installed version and forward-only next step for a non-increasing update', async () => {
    const { logger, errors } = makeContextLogger();
    const versionError = new MarketplaceVersionError(
      'VERSION_NOT_HIGHER',
      '@kb-labs/test-plugin',
      '1.4.0',
      '1.4.0',
    );
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(versionError, true),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-plugin@1.4.0'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode, response.body).toBe(409);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_VERSION_NOT_HIGHER',
        message: expect.stringContaining('installed version 1.4.0'),
        hint: expect.stringContaining('Only a version higher than 1.4.0'),
        correlationId: expect.any(String),
        details: { installedVersion: '1.4.0', requestedVersion: '1.4.0' },
      },
    });
    expect(response.body).not.toContain('MarketplaceVersionError');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error?.message).toContain('resolved 1.4.0');
    expect(errors[0]?.fields).toMatchObject({ requestId: correlationId, errorCode: 'KB_MARKETPLACE_VERSION_NOT_HIGHER' });
  });

  it('rejects singular packageId on POST /packages/update instead of updating all packages', async () => {
    const { logger } = makeContextLogger();
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(new Error('should not be called'), true),
    });
    const updateSpy = vi.spyOn(service, 'update');
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/update',
      payload: { packageId: '@kb-labs/nonexistent', scope: 'platform' },
    });

    expect(response.statusCode).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  // case: S-220.3
  it('maps Fastify request validation through the same logged UX boundary', async () => {
    const { logger, errors } = makeContextLogger();
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(new Error('unused'), true),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode).toBe(400);
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', correlationId: expect.any(String) },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.fields).toMatchObject({ requestId: correlationId, errorCode: 'KB_RUNTIME_INPUT_INVALID' });
  });

  // case: S-220.2
  it('turns unexpected service failures into correlated internal-error envelopes', async () => {
    const { logger, errors } = makeContextLogger();
    const service = makeMarketplaceService({
      platformRoot: tmpdir(),
      logger,
      source: createFailingSource(new Error('private adapter loader detail'), true),
    });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode).toBe(500);
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_UNEXPECTED', correlationId: expect.any(String) },
    });
    expect(response.body).not.toContain('private adapter loader detail');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error?.message).toContain('private adapter loader detail');
    expect(errors[0]?.error?.stack).toContain('private adapter loader detail');
    expect(errors[0]?.fields).toMatchObject({ correlationId, requestId: correlationId, errorCode: 'KB_RUNTIME_UNEXPECTED' });
  });

  // case: S-220.11
  it('catalogues a broken installed adapter manifest and rolls back the platform install', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-adapter-rollback-'));
    roots.push(root);
    const packageRoot = path.join(root, 'package');
    await mkdir(packageRoot, { recursive: true });
    await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@kb-labs/test-adapter', version: '1.0.0', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
    }));
    await writeFile(path.join(packageRoot, 'manifest.mjs'), 'export const manifest = { schema: "kb.adapter/1", implements: "ICache" };');
    let packageInstalled = false;
    let packageCommitted = false;
    const source: PackageSource = {
      async resolve() {
        return { id: '@kb-labs/test-adapter', version: '1.0.0', integrity: 'sha256-test', source: 'marketplace', primaryKind: 'adapter' };
      },
      async install(pkg) {
        packageInstalled = true;
        return { id: pkg.id, version: pkg.version, packageRoot, integrity: pkg.integrity };
      },
      async remove() {},
      async commitInstall() { packageCommitted = true; },
      async rollbackInstall() { packageInstalled = false; },
    };
    const { logger, errors } = makeContextLogger();
    const service = makeMarketplaceService({ platformRoot: root, logger, source });
    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await injectAsPlatformAdmin(server, {
      method: 'POST',
      url: '/api/v1/marketplace/packages/install',
      payload: { specs: ['@kb-labs/test-adapter'], scope: 'platform' },
    });
    const result = response.json();
    const correlationId = result.error?.correlationId;

    expect(response.statusCode).toBe(422);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_ADAPTER_MANIFEST_LOAD',
        correlationId: expect.any(String),
        hint: expect.stringContaining('kb marketplace doctor --scope platform'),
      },
    });
    expect(packageInstalled).toBe(false);
    expect(packageCommitted).toBe(false);
    expect(errors[0]?.fields).toMatchObject({ correlationId, errorCode: 'KB_ADAPTER_MANIFEST_LOAD' });
    expect(errors[0]?.error?.stack).toContain('AdapterManifestLoadError');
  });

  // case: S-435.1
  it('enriches GET /packages entries with studioRoute and permissions from the plugin manifest', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'marketplace-packages-enrich-'));
    roots.push(root);
    const pluginRoot = path.join(root, 'plugins', 'agents');
    await mkdir(path.join(pluginRoot, 'dist'), { recursive: true });
    await writeFile(path.join(pluginRoot, 'package.json'), JSON.stringify({
      name: '@kb-labs/agents',
      version: '1.0.0',
      type: 'module',
      kb: { manifest: './dist/manifest.js' },
    }));
    await writeFile(path.join(pluginRoot, 'dist', 'manifest.json'), JSON.stringify({
      schema: 'kb.plugin/3',
      id: '@kb-labs/agents',
      version: '1.0.0',
      permissions: {
        fs: { mode: 'read', allow: ['src/**'] },
        network: { fetch: ['https://example.com'] },
      },
      studio: {
        version: 2,
        pages: [{ id: 'agent.overview', route: '/p/agent', entry: './AgentsPage' }],
      },
    }));

    await mkdir(path.join(root, '.kb'), { recursive: true });
    await writeFile(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {
        '@kb-labs/agents': {
          link: './plugins/agents',
          enabled: true,
          source: 'local',
          version: '1.0.0',
        },
      },
    }));

    const { logger } = makeContextLogger();
    const service = makeMarketplaceService({
      platformRoot: root,
      logger,
      source: createFailingSource(new Error('unused'), true),
    });

    const server = await createServer({ service, logger });
    servers.push(server);

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/marketplace/packages?scope=platform',
      headers: platformAdminHeaders,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { entries: Array<Record<string, unknown>>; total: number };
    expect(body.total).toBe(1);
    expect(body.entries[0]?.studioRoute).toBe('/p/agent');
    expect(Array.isArray(body.entries[0]?.permissions)).toBe(true);
    expect((body.entries[0]?.permissions as string[]).length).toBeGreaterThan(0);
  });
});
