import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import type { ICache, ILogger, IStorage } from '@kb-labs/core-platform';
import { RegistryService } from '@kb-labs/marketplace-registry-core';
import { registerPackageRoutes } from '../routes/packages.js';
import { createRegistryAuthMiddleware } from '../auth-middleware.js';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createRegistryServer } from '../server.js';

const REGISTRY_INTERNAL_SECRET = 'registry-test-internal-secret';
const gatewayHeaders = (authCtx?: { namespaceId: string; permissions?: string[]; type?: 'user' | 'machine' }): Record<string, string> => ({
  'x-internal-secret': REGISTRY_INTERNAL_SECRET,
  ...(authCtx ? {
    'x-kb-auth-type': authCtx.type ?? 'machine',
    'x-kb-auth-user-id': 'test-user',
    'x-kb-auth-namespace-id': authCtx.namespaceId,
    'x-kb-auth-tier': 'free',
    'x-kb-auth-permissions': JSON.stringify(authCtx.permissions ?? [PERMISSIONS.REGISTRY_PUBLISH]),
  } : {}),
});

// ── Minimal logger ─────────────────────────────────────────────────────────────

const noopLog: ILogger = {
  trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(),
  error: vi.fn(), fatal: vi.fn(), flush: vi.fn().mockResolvedValue(undefined), child: () => noopLog,
};

// ── Registry service mock ──────────────────────────────────────────────────────

function makeMockRegistry() {
  const pkg = {
    name: 'my-plugin',
    authorHandle: 'kirill',
    authorNamespaceId: 'ns-kirill',
    visibility: 'public' as const,
    trust: 'untrusted' as const,
    allowlist: [],
    versions: [{ version: '1.0.0', publishedAt: '2024-01-01T00:00:00.000Z', integrity: 'sha256-abc', yanked: false }],
    deprecated: false,
    featured: false,
    badges: [],
    tags: [],
    meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin' },
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };

  return {
    resolveIdentity: vi.fn().mockResolvedValue({
      status: 'found',
      package: {
        id: '@kirill/my-plugin', version: '1.0.0', integrity: 'sha256-abc', primaryKind: 'plugin',
        signatureSubject: 'kirill/my-plugin', downloadUrl: 'https://registry.test/api/v1/packages/kirill/my-plugin/1.0.0/tarball',
      },
    }),
    listPublicPackages: vi.fn().mockResolvedValue([{ name: 'my-plugin', fullName: 'kirill/my-plugin', version: '1.0.0', installs: 42 }]),
    getEntry: vi.fn().mockResolvedValue(pkg),
    getVisibleEntry: vi.fn().mockImplementation((entry: unknown) => entry),
    getStats: vi.fn().mockResolvedValue({ installs: 42 }),
    canAccess: vi.fn().mockReturnValue(true),
    resolveShareToken: vi.fn().mockResolvedValue(null),
    listByAuthor: vi.fn().mockResolvedValue([pkg]),
    publish: vi.fn().mockResolvedValue({
      handle: 'kirill',
      name: 'my-plugin',
      version: '1.0.0',
      visibility: 'public',
      trust: 'untrusted',
      installCommand: 'kb marketplace install kb:kirill/my-plugin',
    }),
    updateMeta: vi.fn().mockResolvedValue(undefined),
    yank: vi.fn().mockResolvedValue(undefined),
    deprecate: vi.fn().mockResolvedValue(undefined),
    addToAllowlist: vi.fn().mockResolvedValue(undefined),
    createShareToken: vi.fn().mockResolvedValue({ token: 'kbrt_test', pkg: 'kirill/my-plugin', expiresAt: '' }),
    getTarball: vi.fn().mockResolvedValue({ tarball: Buffer.from('fake'), signature: undefined }),
    incrementInstalls: vi.fn().mockResolvedValue(undefined),
    setFeatured: vi.fn().mockResolvedValue(undefined),
  };
}

// ── App factory ────────────────────────────────────────────────────────────────

async function buildApp(
  authCtx?: { namespaceId: string; permissions?: string[] },
  registry: ReturnType<typeof makeMockRegistry> = makeMockRegistry(),
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(multipart, { limits: { fileSize: 55 * 1024 * 1024 } });

  app.addHook('onRequest', async (req) => {
    const injected = authCtx ? gatewayHeaders(authCtx) : {};
    for (const [name, value] of Object.entries(injected)) { req.headers[name] = value; }
  });
  app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));

  registerPackageRoutes(app, registry as any);

  app.setErrorHandler((err: any, _req, reply) => {
    const code = err.code ?? 'UNKNOWN';
    if (code === 'PACKAGE_NOT_FOUND' || code === 'VERSION_NOT_FOUND') {
      return reply.code(404).send({ error: 'NotFound', code, message: err.message });
    }
    if (code === 'VERSION_ALREADY_EXISTS') {
      return reply.code(409).send({ error: 'Conflict', code, message: err.message });
    }
    if (code === 'TARBALL_TOO_LARGE' || code === 'INVALID_MANIFEST' || code === 'INVALID_METADATA') {
      return reply.code(422).send({ error: 'UnprocessableEntity', code, message: err.message });
    }
    if (code === 'FORBIDDEN') {
      return reply.code(403).send({ error: 'Forbidden', code, message: err.message });
    }
    if (err.statusCode) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    throw err;
  });

  return app;
}

function makeValidTarball(
  meta: { name: string; version: string; identity?: string },
  primaryKind: 'plugin' | 'adapter' = 'plugin',
  marker = 'default',
): Buffer {
  const pad512 = (buf: Buffer) => {
    const rem = buf.length % 512;
    return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem)]);
  };
  const writeStr = (buf: Buffer, str: string, offset: number, len: number) => {
    Buffer.from(str, 'utf8').copy(buf, offset, 0, Math.min(Buffer.byteLength(str, 'utf8'), len));
  };
  const entries: Array<[string, Buffer]> = [
    ['package/package.json', Buffer.from(JSON.stringify({
      name: meta.name,
      version: meta.version,
      type: 'module',
      kb: primaryKind === 'adapter'
        ? { adapter: { manifest: './dist/manifest.js' } }
        : { manifest: './dist/manifest.js' },
    }))],
    ['package/dist/manifest.js', Buffer.from(`export const manifest = ${JSON.stringify({ id: meta.identity, version: meta.version, marker })};\n`)],
    ['package/kb.registry.json', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      packageName: meta.name,
      version: meta.version,
      ...(meta.identity !== undefined ? { identity: meta.identity } : {}),
      primaryKind,
    }))],
  ];
  const blocks: Buffer[] = [];
  for (const [name, content] of entries) {
    const hdr = Buffer.alloc(512);
    writeStr(hdr, name, 0, 100);
    writeStr(hdr, '0000644\0', 100, 8);
    writeStr(hdr, '0000000\0', 108, 8);
    writeStr(hdr, '0000000\0', 116, 8);
    writeStr(hdr, `${content.length.toString(8).padStart(11, '0')}\0`, 124, 12);
    writeStr(hdr, `${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12);
    hdr.fill(0x20, 148, 156);
    hdr[156] = '0'.charCodeAt(0);
    writeStr(hdr, 'ustar\0', 257, 6);
    writeStr(hdr, '00', 263, 2);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) { sum += hdr[i]!; }
    writeStr(hdr, `${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    blocks.push(hdr, pad512(content));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function publishMultipartBody(tarball: Buffer, meta: Record<string, unknown>): { boundary: string; payload: Buffer } {
  const boundary = 'kb-registry-test-boundary';
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="tarball"; filename="package.tgz"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    tarball,
    Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}--\r\n`),
  ]);
  return { boundary, payload };
}

// ── Test suites ────────────────────────────────────────────────────────────────

describe('GET /api/v1/packages (public)', () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildApp(); });
  afterAll(() => app.close());

  it('AC-01: 200 with package list', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/packages', headers: gatewayHeaders() });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body[0]).toMatchObject({ name: 'my-plugin' });
  });
});

describe('GET /api/v1/packages/:handle/:name (public)', () => {
  it('AC-10: 200 for accessible package', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/packages/kirill/my-plugin', headers: gatewayHeaders() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'my-plugin' });
    await app.close();
  });

  it('AC-11: 403 when canAccess returns false', async () => {
    const app = await buildApp();
    const registry = makeMockRegistry();
    registry.canAccess.mockReturnValue(false);
    registry.getEntry.mockResolvedValue({
      name: 'private-pkg',
      authorHandle: 'kirill',
      authorNamespaceId: 'ns-kirill',
      visibility: 'private',
      trust: 'untrusted',
      allowlist: [],
      versions: [],
      deprecated: false,
      featured: false,
      badges: [],
      tags: [],
      meta: { name: 'private-pkg', version: '1.0.0', identity: '@kirill/private-pkg' },
      createdAt: '',
      updatedAt: '',
    });
    const freshApp = Fastify({ logger: false });
    await freshApp.register(multipart, {});
    freshApp.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(freshApp, registry as any);
    const res = await freshApp.inject({ method: 'GET', url: '/api/v1/packages/kirill/private-pkg', headers: gatewayHeaders() });
    expect(res.statusCode).toBe(403);
    await freshApp.close();
    await app.close();
  });

  it('passes the optional forwarded namespace to canAccess for a private package', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    const entry = {
      name: 'private-pkg', authorHandle: 'kirill', authorNamespaceId: 'ns-kirill',
      visibility: 'private' as const, trust: 'untrusted' as const, allowlist: [], versions: [],
      deprecated: false, featured: false, badges: [], tags: [], meta: { name: 'private-pkg', version: '1.0.0', identity: '@kirill/private-pkg' },
      createdAt: '', updatedAt: '',
    };
    registry.getEntry.mockResolvedValue(entry);
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/packages/kirill/private-pkg',
      headers: gatewayHeaders({ namespaceId: 'tenant-1' }),
    });
    expect(response.statusCode).toBe(200);
    expect(registry.canAccess).toHaveBeenCalledWith(entry, 'tenant-1', null);
    await app.close();
  });

  it('AC-12: 404 when package does not exist', async () => {
    const app = Fastify({ logger: false });
    await app.register(multipart, {});
    const registry = makeMockRegistry();
    registry.getEntry.mockResolvedValue(null);
    registerPackageRoutes(app, registry as any);
    const res = await app.inject({ method: 'GET', url: '/api/v1/packages/kirill/ghost' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('GET /api/v1/packages/:handle/:name/stats', () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildApp(); });
  afterAll(() => app.close());

  it('AC-20: returns stats with installs count', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/packages/kirill/my-plugin/stats', headers: gatewayHeaders() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ installs: 42 });
  });
});

describe('public Registry resolution and tarball access', () => {
  // case: S-268.1
  it('resolves and downloads a public package through the Gateway service identity without a Registry user identity', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const resolution = await app.inject({
      method: 'GET', url: '/api/v1/resolve?identity=%40kirill%2Fmy-plugin', headers: gatewayHeaders(),
    });
    expect(resolution.statusCode).toBe(200);
    expect(registry.canAccess).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'public' }), null, null, '1.0.0');

    const download = await app.inject({
      method: 'GET', url: '/api/v1/packages/kirill/my-plugin/1.0.0/tarball', headers: gatewayHeaders(),
    });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload).toEqual(Buffer.from('fake'));
    expect(registry.canAccess).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'public' }), null, null, '1.0.0');
    await app.close();
  });

  it('hides an anonymous private tarball as VERSION_NOT_FOUND before reading or counting it', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    registry.getEntry.mockResolvedValue({
      name: 'my-plugin', authorHandle: 'kirill', authorNamespaceId: 'ns-kirill',
      visibility: 'private', trust: 'untrusted', allowlist: [], versions: [{ version: '1.0.0', visibility: 'private' }], deprecated: false,
      featured: false, badges: [], tags: [], meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin' },
      createdAt: '', updatedAt: '',
    });
    registry.canAccess.mockReturnValue(false);
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const response = await app.inject({
      method: 'GET', url: '/api/v1/packages/kirill/my-plugin/1.0.0/tarball', headers: gatewayHeaders(),
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'VERSION_NOT_FOUND' });
    expect(registry.canAccess).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'private' }), null, null, '1.0.0');
    expect(registry.getTarball).not.toHaveBeenCalled();
    expect(registry.incrementInstalls).not.toHaveBeenCalled();
    await app.close();
  });

  it('does not distinguish an unknown tarball version from an inaccessible private version', async () => {
    const registry = makeMockRegistry();
    registry.getEntry.mockResolvedValue({
      name: 'my-plugin', authorHandle: 'kirill', authorNamespaceId: 'ns-kirill', visibility: 'public',
      trust: 'untrusted', allowlist: [], versions: [
        { version: '1.0.0' }, { version: '9.9.9', visibility: 'private' },
      ],
      deprecated: false, featured: false, badges: [], tags: [],
      meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin' }, createdAt: '', updatedAt: '',
    });
    registry.canAccess.mockReturnValue(false);
    const app = await buildApp(undefined, registry);
    const knownPrivate = await app.inject({ method: 'GET', url: '/api/v1/packages/kirill/my-plugin/1.0.0/tarball', headers: gatewayHeaders() });
    const hiddenVersion = await app.inject({ method: 'GET', url: '/api/v1/packages/kirill/my-plugin/9.9.9/tarball', headers: gatewayHeaders() });
    const absentVersion = await app.inject({ method: 'GET', url: '/api/v1/packages/kirill/my-plugin/8.8.8/tarball', headers: gatewayHeaders() });
    expect(knownPrivate.statusCode).toBe(404);
    expect(hiddenVersion.statusCode).toBe(knownPrivate.statusCode);
    expect(absentVersion.statusCode).toBe(404);
    expect(hiddenVersion.json()).toMatchObject({ code: 'VERSION_NOT_FOUND' });
    expect(absentVersion.json()).toMatchObject({ code: 'VERSION_NOT_FOUND' });
    expect(knownPrivate.json()).toMatchObject({ code: 'VERSION_NOT_FOUND' });
    expect(registry.getTarball).not.toHaveBeenCalled();
    await app.close();

    const publicRegistry = makeMockRegistry();
    const publicApp = await buildApp(undefined, publicRegistry);
    const publicUnknown = await publicApp.inject({
      method: 'GET', url: '/api/v1/packages/kirill/my-plugin/9.9.9/tarball', headers: gatewayHeaders(),
    });
    const publicAbsent = await publicApp.inject({
      method: 'GET', url: '/api/v1/packages/kirill/my-plugin/8.8.8/tarball', headers: gatewayHeaders(),
    });
    expect(publicUnknown.statusCode).toBe(404);
    expect(publicUnknown.json()).toMatchObject({ code: 'VERSION_NOT_FOUND' });
    expect(publicUnknown.json()).toEqual(hiddenVersion.json());
    expect(publicAbsent.json()).toEqual(absentVersion.json());
    await publicApp.close();

    const ownerRegistry = makeMockRegistry();
    const ownerApp = await buildApp({ namespaceId: 'ns-kirill' }, ownerRegistry);
    const ownerUnknown = await ownerApp.inject({ method: 'GET', url: '/api/v1/packages/kirill/my-plugin/9.9.9/tarball' });
    expect(ownerUnknown.statusCode).toBe(404);
    expect(ownerUnknown.json()).toMatchObject({ code: 'VERSION_NOT_FOUND' });
    await ownerApp.close();
  });

  // case: S-340.2
  it('passes caller access to the Registry byte read for a fresh authorization check', async () => {
    const registry = makeMockRegistry();
    registry.canAccess.mockReturnValue(true);
    registry.getTarball.mockRejectedValue(Object.assign(new Error('Version 1.0.0 not found'), { code: 'VERSION_NOT_FOUND' }));
    const app = await buildApp(undefined, registry);

    const response = await app.inject({
      method: 'GET', url: '/api/v1/packages/kirill/my-plugin/1.0.0/tarball', headers: gatewayHeaders(),
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'VERSION_NOT_FOUND' });
    expect(registry.getTarball).toHaveBeenCalledWith('kirill', 'my-plugin', '1.0.0', {
      namespaceId: null,
      shareToken: null,
    });
    expect(registry.incrementInstalls).not.toHaveBeenCalled();
    await app.close();
  });

  // case: S-268.21
  it('checks visibility of the requested tarball version before reading or counting it', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    const baseEntry = await registry.getEntry('kirill', 'my-plugin');
    registry.getEntry.mockResolvedValue({
      ...baseEntry,
      visibility: 'public',
      versions: [
        { version: '1.0.0', visibility: 'private' },
        { version: '2.0.0', visibility: 'public' },
      ],
    });
    registry.canAccess.mockImplementation((_entry, _namespace, _token, version) => version !== '1.0.0');
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const privateDownload = await app.inject({
      method: 'GET', url: '/api/v1/packages/kirill/my-plugin/1.0.0/tarball', headers: gatewayHeaders(),
    });
    expect(privateDownload.statusCode).toBe(404);
    expect(privateDownload.json()).toMatchObject({ code: 'VERSION_NOT_FOUND' });
    expect(registry.canAccess).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'public' }), null, null, '1.0.0');
    expect(registry.getTarball).not.toHaveBeenCalled();
    expect(registry.incrementInstalls).not.toHaveBeenCalled();
    await app.close();
  });

  // case: S-268.21
  it('returns only accessible version metadata and the matching metadata snapshot', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    const baseEntry = await registry.getEntry('kirill', 'my-plugin');
    const entry = {
      ...baseEntry,
      visibility: 'private',
      meta: { name: 'my-plugin', version: '2.0.0', identity: '@kirill/my-plugin', description: 'private release' },
      versions: [
        { version: '1.0.0', visibility: 'public', meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin', description: 'public release' } },
        { version: '2.0.0', visibility: 'private', meta: { name: 'my-plugin', version: '2.0.0', identity: '@kirill/my-plugin', description: 'private release' } },
      ],
    };
    registry.getEntry.mockResolvedValue(entry);
    registry.getVisibleEntry.mockImplementation((value) => ({
      ...value,
      authorNamespaceId: '',
      allowlist: [],
      visibility: 'public',
      meta: value.versions[0].meta,
      versions: [value.versions[0]],
    }));
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const response = await app.inject({ method: 'GET', url: '/api/v1/packages/kirill/my-plugin', headers: gatewayHeaders() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      visibility: 'public', authorNamespaceId: '', allowlist: [],
      meta: { version: '1.0.0', description: 'public release' },
      versions: [{ version: '1.0.0', visibility: 'public' }],
    });
    expect(response.json().versions).toHaveLength(1);
    expect(registry.getVisibleEntry).toHaveBeenCalledWith(entry, null, null);
    await app.close();
  });

  // case: S-268.21
  it('does not expose stats for a package with no accessible versions', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    const baseEntry = await registry.getEntry('kirill', 'my-plugin');
    registry.getEntry.mockResolvedValue({ ...baseEntry, visibility: 'private' });
    registry.canAccess.mockReturnValue(false);
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const response = await app.inject({ method: 'GET', url: '/api/v1/packages/kirill/my-plugin/stats', headers: gatewayHeaders() });
    expect(response.statusCode).toBe(403);
    expect(registry.getStats).not.toHaveBeenCalled();
    await app.close();
  });

  it('keeps exact private identity resolution behind the Registry access check', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    registry.resolveIdentity.mockResolvedValue({
      status: 'found',
      package: {
        id: 'my-plugin', version: '1.0.0', integrity: 'sha256-abc', primaryKind: 'plugin',
        signatureSubject: 'kirill/my-plugin', downloadUrl: 'https://registry.test/api/v1/packages/kirill/my-plugin/1.0.0/tarball',
      },
    });
    registry.getEntry.mockResolvedValue({
      name: 'my-plugin', authorHandle: 'kirill', authorNamespaceId: 'ns-kirill',
      visibility: 'private', trust: 'untrusted', allowlist: [], versions: [], deprecated: false,
      featured: false, badges: [], tags: [], meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin' },
      createdAt: '', updatedAt: '',
    });
    registry.canAccess.mockReturnValue(false);
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const response = await app.inject({
      method: 'GET', url: '/api/v1/resolve?identity=%40kirill%2Fmy-plugin', headers: gatewayHeaders(),
    });
    expect(response.statusCode).toBe(403);
    expect(registry.canAccess).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'private' }), null, null, '1.0.0');
    await app.close();
  });

  // case: S-268.21
  it('denies an explicitly pinned private release even when the package has a public release', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    registry.resolveIdentity.mockResolvedValue({
      status: 'found',
      package: {
        id: 'my-plugin', version: '1.0.0', integrity: 'sha256-abc', primaryKind: 'plugin',
        signatureSubject: 'kirill/my-plugin', downloadUrl: 'https://registry.test/api/v1/packages/kirill/my-plugin/1.0.0/tarball',
      },
    });
    registry.getEntry.mockResolvedValue({
      name: 'my-plugin', authorHandle: 'kirill', authorNamespaceId: 'ns-kirill',
      visibility: 'public', trust: 'untrusted', allowlist: [],
      versions: [
        { version: '1.0.0', visibility: 'private' },
        { version: '2.0.0', visibility: 'public' },
      ],
      deprecated: false, featured: false, badges: [], tags: [],
      meta: { name: 'my-plugin', version: '2.0.0', identity: '@kirill/my-plugin' }, createdAt: '', updatedAt: '',
    });
    registry.canAccess.mockImplementation((_entry, _namespace, _token, version) => version !== '1.0.0');
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const response = await app.inject({
      method: 'GET', url: '/api/v1/resolve?identity=%40kirill%2Fmy-plugin&version=1.0.0', headers: gatewayHeaders(),
    });
    expect(response.statusCode).toBe(403);
    expect(registry.resolveIdentity).toHaveBeenCalledWith('@kirill/my-plugin', null, null, '1.0.0');
    expect(registry.canAccess).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'public' }), null, null, '1.0.0');
    await app.close();
  });

  // case: S-268.20
  it('resolves a share-token target before short-name selection', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    const share = { pkg: 'kirill/my-plugin' };
    registry.resolveShareToken.mockResolvedValue(share);
    registry.resolveIdentity.mockResolvedValue({
      status: 'found',
      package: {
        id: 'my-plugin', version: '1.0.0', integrity: 'sha256-abc', primaryKind: 'plugin',
        signatureSubject: 'kirill/my-plugin', downloadUrl: 'https://registry.test/api/v1/packages/kirill/my-plugin/1.0.0/tarball',
      },
    });
    registry.getEntry.mockResolvedValue({
      name: 'my-plugin', authorHandle: 'kirill', authorNamespaceId: 'ns-kirill',
      visibility: 'private', trust: 'untrusted', allowlist: [], versions: [], deprecated: false,
      featured: false, badges: [], tags: [], meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin' },
      createdAt: '', updatedAt: '',
    });
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const response = await app.inject({
      method: 'GET', url: '/api/v1/resolve?identity=widget&token=kbrt_valid', headers: gatewayHeaders(),
    });
    expect(response.statusCode).toBe(200);
    expect(registry.resolveShareToken).toHaveBeenCalledWith('kbrt_valid');
    expect(registry.resolveIdentity).toHaveBeenCalledWith('widget', null, share, undefined);
    expect(registry.resolveShareToken.mock.invocationCallOrder[0]).toBeLessThan(registry.resolveIdentity.mock.invocationCallOrder[0]!);
    expect(registry.canAccess).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'private' }), null, share, '1.0.0');
    await app.close();
  });

  // case: S-268.20
  it('passes duplicate canonical identities through the publish API', async () => {
    const registry = makeMockRegistry();
    const publishAs = async (namespaceId: string, handle: string, name: string, identity: string, visibility: 'public' | 'private') => {
      const app = await buildApp({ namespaceId }, registry);
      const { boundary, payload } = publishMultipartBody(Buffer.from(`${handle}/${name}`), {
        meta: { name, version: '1.0.0', identity }, visibility, primaryKind: 'plugin',
      });
      try {
        return await app.inject({
          method: 'POST', url: '/api/v1/packages/publish', payload,
          headers: {
            ...gatewayHeaders({ namespaceId }),
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'x-author-handle': handle,
          },
        });
      } finally { await app.close(); }
    };

    expect((await publishAs('ns-public', 'public-author', 'widget-public', '@shared/widget', 'public')).statusCode).toBe(201);
    expect((await publishAs('ns-private', 'private-author', 'widget-private', '@shared/widget', 'private')).statusCode).toBe(201);
    expect(registry.publish).toHaveBeenCalledTimes(2);
    expect(registry.publish).toHaveBeenNthCalledWith(1, expect.any(Buffer), {
      meta: { name: 'widget-public', version: '1.0.0', identity: '@shared/widget' }, visibility: 'public', primaryKind: 'plugin',
    }, 'public-author', 'ns-public', { officialPublisherAuthorized: false });
    expect(registry.publish).toHaveBeenNthCalledWith(2, expect.any(Buffer), {
      meta: { name: 'widget-private', version: '1.0.0', identity: '@shared/widget' }, visibility: 'private', primaryKind: 'plugin',
    }, 'private-author', 'ns-private', { officialPublisherAuthorized: false });
  });

  // case: S-268.22
  it('returns forbidden when an authenticated namespace tries to append another namespace package', async () => {
    const registry = makeMockRegistry();
    registry.publish.mockRejectedValueOnce(Object.assign(
      new Error('Authenticated namespace does not own kirill/my-plugin'), { code: 'FORBIDDEN' },
    ));
    const app = await buildApp({ namespaceId: 'ns-other' }, registry);
    const { boundary, payload } = publishMultipartBody(Buffer.from('unauthorized version'), {
      meta: { name: 'my-plugin', version: '1.1.0', identity: '@kirill/my-plugin' },
      visibility: 'public', primaryKind: 'plugin',
    });
    try {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/packages/publish', payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'ns-other' }),
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'x-author-handle': 'kirill',
        },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'FORBIDDEN' });
      expect(registry.publish).toHaveBeenCalledWith(expect.any(Buffer), {
        meta: { name: 'my-plugin', version: '1.1.0', identity: '@kirill/my-plugin' },
        visibility: 'public', primaryKind: 'plugin',
      }, 'kirill', 'ns-other', { officialPublisherAuthorized: false });
    } finally { await app.close(); }
  });

  it('passes the authenticated owner namespace when resolving an exact private identity', async () => {
    const app = Fastify({ logger: false });
    const registry = makeMockRegistry();
    const privateEntry = {
      name: 'my-plugin', authorHandle: 'kirill', authorNamespaceId: 'ns-kirill',
      visibility: 'private' as const, trust: 'untrusted' as const, allowlist: [], versions: [],
      deprecated: false, featured: false, badges: [], tags: [], meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin' },
      createdAt: '', updatedAt: '',
    };
    registry.resolveIdentity.mockResolvedValue({
      status: 'found',
      package: {
        id: 'my-plugin', version: '1.0.0', integrity: 'sha256-abc', primaryKind: 'plugin',
        signatureSubject: 'kirill/my-plugin', downloadUrl: 'https://registry.test/api/v1/packages/kirill/my-plugin/1.0.0/tarball',
      },
    });
    registry.getEntry.mockResolvedValue(privateEntry);
    app.addHook('onRequest', async (request) => {
      for (const [name, value] of Object.entries(gatewayHeaders({ namespaceId: 'ns-kirill' }))) {
        request.headers[name] = value;
      }
    });
    app.addHook('onRequest', createRegistryAuthMiddleware(REGISTRY_INTERNAL_SECRET));
    registerPackageRoutes(app, registry as any);

    const response = await app.inject({
      method: 'GET', url: '/api/v1/resolve?identity=%40kirill%2Fmy-plugin', headers: gatewayHeaders({ namespaceId: 'ns-kirill' }),
    });
    expect(response.statusCode).toBe(200);
    expect(registry.resolveIdentity).toHaveBeenCalledWith('@kirill/my-plugin', 'ns-kirill', null, undefined);
    expect(registry.canAccess).toHaveBeenCalledWith(privateEntry, 'ns-kirill', null, '1.0.0');
    await app.close();
  });
});

describe('Auth-required routes without authContext', () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildApp(); }); // no auth context
  afterAll(() => app.close());

  it('AC-30: POST /api/v1/packages/publish → 401', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/packages/publish' });
    expect(res.statusCode).toBe(401);
  });

  it('AC-31: GET /api/v1/my/packages → 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/my/packages' });
    expect(res.statusCode).toBe(401);
  });

  it('AC-32: POST .../yank → 401', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/packages/kirill/my-plugin/1.0.0/yank' });
    expect(res.statusCode).toBe(401);
  });

  it('AC-33: POST .../deprecate → 401', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/packages/kirill/my-plugin/deprecate' });
    expect(res.statusCode).toBe(401);
  });

  it('AC-34: POST .../share/token → 401', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/packages/kirill/my-plugin/share/token' });
    expect(res.statusCode).toBe(401);
  });
});

describe('Auth-required routes as owner', () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildApp({ namespaceId: 'ns-kirill' }); });
  afterAll(() => app.close());

  it('AC-40: POST .../deprecate → 204 for owner', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/packages/kirill/my-plugin/deprecate',
      payload: { message: 'archived' },
    });
    expect(res.statusCode).toBe(204);
  });

  it('AC-41: POST .../yank → 204 for owner', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/packages/kirill/my-plugin/1.0.0/yank',
      payload: {},
    });
    expect(res.statusCode).toBe(204);
  });

  it('AC-42: POST .../share/token → 201 with token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/packages/kirill/my-plugin/share/token',
      payload: { ttlDays: 7 },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ token: 'kbrt_test' });
  });

  it('AC-43: POST .../share/allowlist → 204', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/packages/kirill/my-plugin/share/allowlist',
      payload: { namespaceId: 'ns-bob' },
    });
    expect(res.statusCode).toBe(204);
  });

  it('AC-44: GET /api/v1/my/packages → 200 with author packages', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/my/packages' });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });
});

describe('Admin route', () => {
  it('AC-50: POST /admin/.../feature without admin scope → 403', async () => {
    const app = await buildApp({ namespaceId: 'ns-kirill' }); // no admin permission
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/packages/kirill/my-plugin/feature',
      payload: { featured: true },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  // case: S-401.10
  it('AC-51: POST /admin/.../feature with canonical registry:admin scope → 204', async () => {
    const app = await buildApp({ namespaceId: 'ns-kirill', permissions: ['registry:admin'] });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/packages/kirill/my-plugin/feature',
      payload: { featured: true },
    });
    expect(res.statusCode).toBe(204);
    await app.close();
  });

  // case: S-401.10
  it('AC-52: POST /admin/.../feature with platform-settings:write scope → 204, and legacy magic admin → 403', async () => {
    const settingsAdminApp = await buildApp({ namespaceId: 'ns-kirill', permissions: ['platform-settings:write'] });
    const okRes = await settingsAdminApp.inject({
      method: 'POST',
      url: '/api/v1/admin/packages/kirill/my-plugin/feature',
      payload: { featured: true },
    });
    expect(okRes.statusCode).toBe(204);
    await settingsAdminApp.close();

    const legacyApp = await buildApp({ namespaceId: 'ns-kirill', permissions: ['admin'] });
    const deniedRes = await legacyApp.inject({
      method: 'POST',
      url: '/api/v1/admin/packages/kirill/my-plugin/feature',
      payload: { featured: true },
    });
    expect(deniedRes.statusCode).toBe(403);
    await legacyApp.close();
  });
});

describe('S-380.4 — API search query length limit and Content-Disposition sanitization', () => {
  // case: S-380.4
  it('rejects ?q= longer than 128 characters with 400', async () => {
    const registry = makeMockRegistry();
    const app = await buildApp(undefined, registry);
    try {
      const longQuery = 'a'.repeat(129);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/packages?q=${longQuery}`,
        headers: gatewayHeaders(),
      });
      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  // case: S-380.4
  it('validates /api/v1/resolve query schema, publish metadata, updateMeta, and share token ttlDays', async () => {
    const registry = makeMockRegistry();
    const app = await buildApp({ namespaceId: 'ns-kirill' }, registry);
    try {
      expect((await app.inject({ method: 'GET', url: '/api/v1/resolve', headers: gatewayHeaders() })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/api/v1/resolve?identity=ok&extra=1', headers: gatewayHeaders() })).statusCode).toBe(400);

      const { boundary, payload } = publishMultipartBody(Buffer.from('tgz'), {
        meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin', description: 'x'.repeat(2001) },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      const badPublish = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        headers: { ...gatewayHeaders({ namespaceId: 'ns-kirill' }), 'x-author-handle': 'kirill', 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload,
      });
      expect(badPublish.statusCode).toBe(422);
      expect(badPublish.json()).toMatchObject({ code: 'INVALID_METADATA' });

      const badMeta = await app.inject({
        method: 'PATCH',
        url: '/api/v1/packages/kirill/my-plugin/meta',
        headers: gatewayHeaders({ namespaceId: 'ns-kirill' }),
        payload: { keywords: ['ok', 42] },
      });
      expect(badMeta.statusCode).toBe(422);

      for (const badTtl of [0, -1, 366, 1.5, '7']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/packages/kirill/my-plugin/share/token',
          headers: gatewayHeaders({ namespaceId: 'ns-kirill' }),
          payload: { ttlDays: badTtl },
        });
        expect(res.statusCode).toBe(400);
      }

      registry.getEntry.mockResolvedValueOnce(null);
      const res404 = await app.inject({
        method: 'PATCH',
        url: '/api/v1/packages/kirill/missing/meta',
        headers: gatewayHeaders({ namespaceId: 'ns-kirill' }),
        payload: { description: 'ok' },
      });
      expect(res404.statusCode).toBe(404);
      expect(res404.json()).toMatchObject({ code: 'PACKAGE_NOT_FOUND' });

      registry.getEntry.mockResolvedValueOnce({
        ...(await registry.getEntry('kirill', 'my-plugin')),
        authorNamespaceId: 'ns-other',
      });
      const res403 = await app.inject({
        method: 'PATCH',
        url: '/api/v1/packages/kirill/my-plugin/meta',
        headers: gatewayHeaders({ namespaceId: 'ns-kirill' }),
        payload: { description: 'ok' },
      });
      expect(res403.statusCode).toBe(403);
      expect(res403.json()).toMatchObject({ code: 'FORBIDDEN' });
    } finally {
      await app.close();
    }
  });
});

describe('official signing and channel HTTP integration', () => {
  function createMemoryStorage(): IStorage {
    const store = new Map<string, Buffer>();
    return {
      read: async (path) => store.get(path) ?? null,
      write: async (path, data) => { store.set(path, Buffer.isBuffer(data) ? data : Buffer.from(data)); },
      writeIfNotExists: async (path, data) => {
        if (store.has(path)) { return false; }
        store.set(path, Buffer.isBuffer(data) ? data : Buffer.from(data));
        return true;
      },
      delete: async (path) => { store.delete(path); },
      list: async (prefix) => [...store.keys()].filter(k => k.startsWith(prefix)),
      exists: async (path) => store.has(path),
    };
  }

  function createMemoryCache(): ICache {
    const store = new Map<string, unknown>();
    return {
      get: async (key) => (store.get(key) as any) ?? null,
      set: async (key, value) => { store.set(key, value); },
      delete: async (key) => { store.delete(key); },
      clear: async () => { store.clear(); },
      setIfNotExists: async (key, value) => {
        if (store.has(key)) { return false; }
        store.set(key, value);
        return true;
      },
      zadd: async () => {},
      zrangebyscore: async () => [],
      zrem: async () => {},
    };
  }

  it('enforces official-only Ed25519 signing, returns 403+hint on impersonation, and supports channel promotion', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const registry = new RegistryService({
      storage: createMemoryStorage(),
      cache: createMemoryCache(),
      logger: noopLog,
      baseUrl: 'https://registry.test',
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialPublisherNamespaces: ['ns-official'],
    });
    const app = await createRegistryServer({
      logger: noopLog,
      registry,
      internalSecret: REGISTRY_INTERNAL_SECRET,
    });

    try {
      // 1. Unauthorized publisher impersonating @kb-labs is rejected with 403 + hint.
      const spoof = publishMultipartBody(Buffer.from('evil'), {
        meta: { name: '@kb-labs/spoof', version: '1.0.0', identity: '@kb-labs/spoof' },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      const spoofRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: spoof.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'ns-attacker' }),
          'x-author-handle': 'attacker',
          'content-type': `multipart/form-data; boundary=${spoof.boundary}`,
        },
      });
      expect(spoofRes.statusCode).toBe(403);
      expect(spoofRes.json()).toMatchObject({ code: 'OFFICIAL_NAMESPACE_FORBIDDEN' });
      expect(spoofRes.json().hint).toBeTruthy();

      // 2. Third-party upload succeeds unsigned with intact SHA-256.
      const thirdPartyBytes = makeValidTarball({ name: 'tool', version: '1.0.0', identity: '@community/tool' }, 'plugin', 'community-pkg');
      const thirdParty = publishMultipartBody(thirdPartyBytes, {
        meta: { name: 'tool', version: '1.0.0', identity: '@community/tool' },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      const thirdPartyRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: thirdParty.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'ns-community' }),
          'x-author-handle': 'community',
          'content-type': `multipart/form-data; boundary=${thirdParty.boundary}`,
        },
      });
      expect(thirdPartyRes.statusCode).toBe(201);
      expect(thirdPartyRes.json().trust).toBe('untrusted');
      expect(thirdPartyRes.json().signature).toBeUndefined();

      // 3. Invalid channel on publish returns 422.
      const badChannel = publishMultipartBody(
        makeValidTarball({ name: 'tool', version: '1.0.1', identity: '@community/tool' }, 'plugin', 'bad-ch'),
        {
          meta: { name: 'tool', version: '1.0.1', identity: '@community/tool' },
          visibility: 'public',
          primaryKind: 'plugin',
          channel: 'nightly',
        },
      );
      const badChannelRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: badChannel.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'ns-community' }),
          'x-author-handle': 'community',
          'content-type': `multipart/form-data; boundary=${badChannel.boundary}`,
        },
      });
      expect(badChannelRes.statusCode).toBe(422);
      expect(badChannelRes.json()).toMatchObject({ code: 'INVALID_CHANNEL' });

      // 4. Official publisher uploads stable 1.0.0, canary 1.1.0-canary.1, and candidate 1.1.0.
      const stableBytes = makeValidTarball({ name: 'adapter', version: '1.0.0', identity: '@kb-labs/adapter' }, 'adapter', 'official-stable-1.0.0');
      const stable = publishMultipartBody(stableBytes, {
        meta: { name: 'adapter', version: '1.0.0', identity: '@kb-labs/adapter' },
        visibility: 'public',
        primaryKind: 'adapter',
        channel: 'stable',
      });
      const stableRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: stable.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'ns-official' }),
          'x-author-handle': 'kb-labs',
          'content-type': `multipart/form-data; boundary=${stable.boundary}`,
        },
      });
      expect(stableRes.statusCode).toBe(201);
      const stableBody = stableRes.json();
      expect(stableBody.trust).toBe('trusted');
      const integrity = `sha256-${createHash('sha256').update(stableBytes).digest('base64')}`;
      expect(cryptoVerify(
        null,
        Buffer.from(JSON.stringify({ integrity, pkg: 'kb-labs/adapter@1.0.0' })),
        publicKey,
        Buffer.from(stableBody.signature.value, 'base64'),
      )).toBe(true);

      const canary = publishMultipartBody(
        makeValidTarball({ name: 'adapter', version: '1.1.0-canary.1', identity: '@kb-labs/adapter' }, 'adapter', 'official-canary-1.1.0'),
        {
          meta: { name: 'adapter', version: '1.1.0-canary.1', identity: '@kb-labs/adapter' },
          visibility: 'public',
          primaryKind: 'adapter',
          channel: 'canary',
        },
      );
      expect((await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: canary.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'ns-official' }),
          'x-author-handle': 'kb-labs',
          'content-type': `multipart/form-data; boundary=${canary.boundary}`,
        },
      })).statusCode).toBe(201);

      const candidateBytes = makeValidTarball({ name: 'adapter', version: '1.1.0', identity: '@kb-labs/adapter' }, 'adapter', 'official-candidate-1.1.0');
      const candidate = publishMultipartBody(candidateBytes, {
        meta: { name: 'adapter', version: '1.1.0', identity: '@kb-labs/adapter' },
        visibility: 'public',
        primaryKind: 'adapter',
        channel: 'candidate',
      });
      expect((await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: candidate.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'ns-official' }),
          'x-author-handle': 'kb-labs',
          'content-type': `multipart/form-data; boundary=${candidate.boundary}`,
        },
      })).statusCode).toBe(201);

      // Default resolve stays on 1.0.0; explicit channel=canary returns 1.1.0-canary.1.
      const defaultResolve = await app.inject({
        method: 'GET',
        url: '/api/v1/resolve?identity=%40kb-labs%2Fadapter',
        headers: gatewayHeaders(),
      });
      expect(defaultResolve.statusCode).toBe(200);
      expect(defaultResolve.json()).toMatchObject({ status: 'found', package: { version: '1.0.0' } });

      const canaryResolve = await app.inject({
        method: 'GET',
        url: '/api/v1/resolve?identity=%40kb-labs%2Fadapter&channel=canary',
        headers: gatewayHeaders(),
      });
      expect(canaryResolve.statusCode).toBe(200);
      expect(canaryResolve.json()).toMatchObject({ status: 'found', package: { version: '1.1.0-canary.1' } });

      // Invalid expectedIntegrity returns 422.
      const badIntegrityTypeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/kb-labs/adapter/channels/stable/promote',
        headers: gatewayHeaders({ namespaceId: 'ns-official' }),
        payload: { version: '1.1.0', expectedRevision: 1, expectedIntegrity: '   ' },
      });
      expect(badIntegrityTypeRes.statusCode).toBe(422);
      expect(badIntegrityTypeRes.json()).toMatchObject({ code: 'INVALID_CHANNEL' });

      // Wrong expectedIntegrity returns 409 INTEGRITY_MISMATCH without moving stable.
      const wrongIntegrityRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/kb-labs/adapter/channels/stable/promote',
        headers: gatewayHeaders({ namespaceId: 'ns-official' }),
        payload: { version: '1.1.0', expectedRevision: 1, expectedIntegrity: 'sha256-wrong' },
      });
      expect(wrongIntegrityRes.statusCode).toBe(409);
      expect(wrongIntegrityRes.json()).toMatchObject({ code: 'INTEGRITY_MISMATCH' });

      const unchangedStableRes = await app.inject({
        method: 'GET',
        url: '/api/v1/packages/kb-labs/adapter/channels',
        headers: gatewayHeaders(),
      });
      expect(unchangedStableRes.statusCode).toBe(200);
      expect(unchangedStableRes.json()).toMatchObject({ stable: { version: '1.0.0', revision: 1 } });

      // Stale revision fails with 409; valid promotion with matching expectedIntegrity moves stable to 1.1.0.
      const conflictRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/kb-labs/adapter/channels/stable/promote',
        headers: gatewayHeaders({ namespaceId: 'ns-official' }),
        payload: { version: '1.1.0', expectedRevision: 5 },
      });
      expect(conflictRes.statusCode).toBe(409);
      expect(conflictRes.json()).toMatchObject({ code: 'CHANNEL_REVISION_CONFLICT' });

      const candidateIntegrity = `sha256-${createHash('sha256').update(candidateBytes).digest('base64')}`;
      const promoteRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/kb-labs/adapter/channels/stable/promote',
        headers: gatewayHeaders({ namespaceId: 'ns-official' }),
        payload: { version: '1.1.0', expectedRevision: 1, expectedIntegrity: candidateIntegrity },
      });
      expect(promoteRes.statusCode).toBe(200);
      expect(promoteRes.json()).toMatchObject({ channel: 'stable', version: '1.1.0', previousVersion: '1.0.0', revision: 2 });

      const channelsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/packages/kb-labs/adapter/channels',
        headers: gatewayHeaders(),
      });
      expect(channelsRes.statusCode).toBe(200);
      expect(channelsRes.json()).toMatchObject({
        stable: { version: '1.1.0', revision: 2 },
        canary: { version: '1.1.0-canary.1', revision: 1 },
        candidate: { version: '1.1.0', revision: 1 },
      });
    } finally {
      await app.close();
    }
  });

  // case: S-338.1
  it('authorizes tenant-allowlisted user with effective registry:admin for official publishing while rejecting community users and narrowed PATs', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const registry = new RegistryService({
      storage: createMemoryStorage(),
      cache: createMemoryCache(),
      logger: noopLog,
      baseUrl: 'https://registry.test',
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialPublisherNamespaces: ['kblabs-cloud'],
    });
    const app = await createRegistryServer({
      logger: noopLog,
      registry,
      internalSecret: REGISTRY_INTERNAL_SECRET,
    });

    try {
      const makeAdapterPayload = () =>
        publishMultipartBody(
          makeValidTarball({ name: 'official-adapter', version: '1.0.0', identity: '@kb-labs/official-adapter' }, 'adapter', 'official-tenant-admin'),
          {
            meta: { name: 'official-adapter', version: '1.0.0', identity: '@kb-labs/official-adapter' },
            visibility: 'public',
            primaryKind: 'adapter',
          },
        );

      // Community registry-author in the same allowlisted tenant -> 403 OFFICIAL_NAMESPACE_FORBIDDEN
      const community = makeAdapterPayload();
      const communityRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: community.payload,
        headers: {
          ...gatewayHeaders({
            type: 'user',
            namespaceId: 'kblabs-cloud',
            permissions: [PERMISSIONS.REGISTRY_PUBLISH],
          }),
          'x-kb-auth-user-id': 'usr-community',
          'x-author-handle': 'kb-labs',
          'content-type': `multipart/form-data; boundary=${community.boundary}`,
        },
      });
      expect(communityRes.statusCode).toBe(403);
      expect(communityRes.json()).toMatchObject({ code: 'OFFICIAL_NAMESPACE_FORBIDDEN' });

      // Admin user with narrowed PAT lacking registry:admin -> 403 OFFICIAL_NAMESPACE_FORBIDDEN
      const narrowed = makeAdapterPayload();
      const narrowedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: narrowed.payload,
        headers: {
          ...gatewayHeaders({
            type: 'user',
            namespaceId: 'kblabs-cloud',
            permissions: [PERMISSIONS.REGISTRY_PUBLISH, PERMISSIONS.REGISTRY_ADMIN],
          }),
          'x-kb-auth-user-id': 'usr-admin',
          'x-kb-auth-pat-permissions': JSON.stringify([PERMISSIONS.REGISTRY_PUBLISH]),
          'x-author-handle': 'kb-labs',
          'content-type': `multipart/form-data; boundary=${narrowed.boundary}`,
        },
      });
      expect(narrowedRes.statusCode).toBe(403);
      expect(narrowedRes.json()).toMatchObject({ code: 'OFFICIAL_NAMESPACE_FORBIDDEN' });

      // Admin user in allowlisted tenant with effective registry:admin -> 201 official signed
      const admin = makeAdapterPayload();
      const adminRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: admin.payload,
        headers: {
          ...gatewayHeaders({
            type: 'user',
            namespaceId: 'kblabs-cloud',
            permissions: [PERMISSIONS.REGISTRY_PUBLISH, PERMISSIONS.REGISTRY_ADMIN],
          }),
          'x-kb-auth-user-id': 'usr-admin',
          'x-author-handle': 'kb-labs',
          'content-type': `multipart/form-data; boundary=${admin.boundary}`,
        },
      });
      expect(adminRes.statusCode).toBe(201);
      expect(adminRes.json()).toMatchObject({
        trust: 'trusted',
        signature: expect.objectContaining({
          algorithm: 'ed25519',
          value: expect.any(String),
        }),
      });
    } finally {
      await app.close();
    }
  });

  it('publishes an unsigned third-party package without meta.identity and returns 201', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const registry = new RegistryService({
      storage: createMemoryStorage(),
      cache: createMemoryCache(),
      logger: noopLog,
      baseUrl: 'https://registry.test',
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });
    const app = await createRegistryServer({
      logger: noopLog,
      registry,
      internalSecret: REGISTRY_INTERNAL_SECRET,
    });

    try {
      const legacyPayload = publishMultipartBody(
        makeValidTarball({ name: 'e2e-pub-12345', version: '1.0.0' }, 'plugin', 'legacy-third-party-tarball'),
        {
          meta: {
            name: 'e2e-pub-12345',
            version: '1.0.0',
            description: 'E2E test package',
            keywords: ['e2e'],
          },
          visibility: 'public',
        },
      );
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: legacyPayload.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'ns-community' }),
          'x-author-handle': 'e2e-1234abcd',
          'content-type': `multipart/form-data; boundary=${legacyPayload.boundary}`,
        },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body).toMatchObject({
        handle: 'e2e-1234abcd',
        name: 'e2e-pub-12345',
        version: '1.0.0',
        visibility: 'public',
        trust: 'untrusted',
        installCommand: 'kb marketplace install e2e-1234abcd/e2e-pub-12345',
      });
      expect(body.signature).toBeUndefined();

      const listing = await app.inject({
        method: 'GET',
        url: '/api/v1/packages',
        headers: gatewayHeaders(),
      });
      expect(listing.statusCode).toBe(200);
      expect(listing.json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'e2e-pub-12345', trust: 'untrusted' })]),
      );
    } finally {
      await app.close();
    }
  });

  it('enforces multipart bounds, mutation rate limits (429 + Retry-After), quotas (422), capacity (507), and suspension (503)', async () => {
    let suspended = false;
    const registry = new RegistryService({
      storage: createMemoryStorage(),
      cache: createMemoryCache(),
      logger: noopLog,
      baseUrl: 'https://registry.test',
      limits: {
        maxTarballBytes: 1024,
        maxPackagesPerAuthor: 1,
        publishSuspended: () => suspended,
      },
    });
    const app = await createRegistryServer({
      logger: noopLog,
      registry,
      internalSecret: REGISTRY_INTERNAL_SECRET,
      maxUploadBytes: 4096,
      maxMutationsPerAuthorPerMinute: 2,
    });

    try {
      // 1. Oversized multipart upload returns 422 TARBALL_TOO_LARGE
      const huge = publishMultipartBody(Buffer.alloc(5000, 0x41), {
        meta: { name: 'big-pkg', version: '1.0.0', identity: '@alice/big-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      const hugeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: huge.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:alice' }),
          'x-author-handle': 'alice',
          'content-type': `multipart/form-data; boundary=${huge.boundary}`,
        },
      });
      expect(hugeRes.statusCode).toBe(422);
      expect(hugeRes.json()).toMatchObject({ code: 'TARBALL_TOO_LARGE' });

      // 2. Extra unexpected file part returns 422 INVALID_METADATA
      const boundary = 'kb-extra-file-boundary';
      const extraFilePayload = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="tarball"; filename="a.tgz"\r\nContent-Type: application/octet-stream\r\n\r\nhi\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="junk"; filename="b.tgz"\r\nContent-Type: application/octet-stream\r\n\r\nno\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n${JSON.stringify({ meta: { name: 'x', version: '1.0.0' }, visibility: 'public' })}\r\n--${boundary}--\r\n`),
      ]);
      const extraRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: extraFilePayload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:alice' }),
          'x-author-handle': 'alice',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
      });
      expect(extraRes.statusCode).toBe(422);
      expect(extraRes.json()).toMatchObject({ code: 'INVALID_METADATA' });

      // 3. Valid publish succeeds; second distinct package hits 422 QUOTA_EXCEEDED
      const validTar = makeValidTarball({ name: 'ok-pkg', version: '1.0.0', identity: '@alice/ok-pkg' }, 'plugin', 'ok');
      const okPayload = publishMultipartBody(validTar, {
        meta: { name: 'ok-pkg', version: '1.0.0', identity: '@alice/ok-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: okPayload.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:alice' }),
          'x-author-handle': 'alice',
          'content-type': `multipart/form-data; boundary=${okPayload.boundary}`,
        },
      });
      expect(okRes.statusCode).toBe(201);

      const p2Tar = makeValidTarball({ name: 'second-pkg', version: '1.0.0', identity: '@alice/second-pkg' }, 'plugin', 's2');
      const p2Payload = publishMultipartBody(p2Tar, {
        meta: { name: 'second-pkg', version: '1.0.0', identity: '@alice/second-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      const p2Res = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: p2Payload.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:alice' }),
          'x-author-handle': 'alice',
          'content-type': `multipart/form-data; boundary=${p2Payload.boundary}`,
        },
      });
      expect(p2Res.statusCode).toBe(422);
      expect(p2Res.json()).toMatchObject({ code: 'QUOTA_EXCEEDED' });

      // 4. Kill-switch suspension returns 503 REGISTRY_PUBLISH_SUSPENDED
      suspended = true;
      const susRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: okPayload.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:alice' }),
          'x-author-handle': 'alice',
          'content-type': `multipart/form-data; boundary=${okPayload.boundary}`,
        },
      });
      expect(susRes.statusCode).toBe(503);
      expect(susRes.json()).toMatchObject({ code: 'REGISTRY_PUBLISH_SUSPENDED' });
      suspended = false;

      // 5. Mutation rate limit returns 429 RATE_LIMITED with Retry-After header
      const m1 = await app.inject({
        method: 'PATCH',
        url: '/api/v1/packages/alice/ok-pkg/meta',
        headers: gatewayHeaders({ namespaceId: 'user:t1:alice' }),
        payload: { description: 'first' },
      });
      const m2 = await app.inject({
        method: 'PATCH',
        url: '/api/v1/packages/alice/ok-pkg/meta',
        headers: gatewayHeaders({ namespaceId: 'user:t1:alice' }),
        payload: { description: 'second' },
      });
      const m3 = await app.inject({
        method: 'PATCH',
        url: '/api/v1/packages/alice/ok-pkg/meta',
        headers: gatewayHeaders({ namespaceId: 'user:t1:alice' }),
        payload: { description: 'third' },
      });
      expect(m1.statusCode).toBe(204);
      expect(m2.statusCode).toBe(204);
      expect(m3.statusCode).toBe(429);
      expect(m3.headers['retry-after']).toBeTruthy();
      expect(m3.json()).toMatchObject({ code: 'RATE_LIMITED' });
    } finally {
      await app.close();
    }
  });

  it('persists allowlisted PATCH /meta updates (HTTP 204), rejects oversized multipart metadata fields with 422, and returns HTTP 507 on capacity exhaustion', async () => {
    const storage = createMemoryStorage();
    const registry = new RegistryService({
      storage,
      cache: createMemoryCache(),
      logger: noopLog,
      baseUrl: 'https://registry.test',
      limits: {
        maxTotalRegistryBytes: 4096,
      },
    });
    const app = await createRegistryServer({
      logger: noopLog,
      registry,
      internalSecret: REGISTRY_INTERNAL_SECRET,
      maxUploadBytes: 8192,
      maxMutationsPerAuthorPerMinute: 10,
    });

    try {
      // 1. Metadata field size boundary: 512 KB succeeds past multipart parser; 512 KB + 1 byte returns 422 INVALID_METADATA (never 400)
      const boundary = 'kb-meta-size-boundary';
      const exactPad = 'a'.repeat(512 * 1024 - 2);
      const exactMetaPayload = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n"${exactPad}"\r\n--${boundary}--\r\n`),
      ]);
      const exactRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: exactMetaPayload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:alice' }),
          'x-author-handle': 'alice',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
      });
      // Valid field passes multipart size gate and stops at missing tarball (400), NOT 422 INVALID_METADATA
      expect(exactRes.statusCode).toBe(400);

      const overPad = 'a'.repeat(512 * 1024 + 1);
      const overMetaPayload = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n${overPad}\r\n--${boundary}--\r\n`),
      ]);
      const overRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: overMetaPayload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:alice' }),
          'x-author-handle': 'alice',
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
      });
      expect(overRes.statusCode).toBe(422);
      expect(overRes.json()).toMatchObject({ code: 'INVALID_METADATA' });

      // 2. Publish valid package, then PATCH allowlisted descriptive metadata (HTTP 204) and verify persistence
      const validTar = makeValidTarball({ name: 'meta-pkg', version: '1.0.0', identity: '@alice/meta-pkg' }, 'plugin', 'm1');
      const pubPayload = publishMultipartBody(validTar, {
        meta: { name: 'meta-pkg', version: '1.0.0', identity: '@alice/meta-pkg', description: 'before' },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      expect((await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: pubPayload.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:alice' }),
          'x-author-handle': 'alice',
          'content-type': `multipart/form-data; boundary=${pubPayload.boundary}`,
        },
      })).statusCode).toBe(201);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/v1/packages/alice/meta-pkg/meta',
        headers: gatewayHeaders({ namespaceId: 'user:t1:alice' }),
        payload: { description: 'after update', keywords: ['cli'], license: 'MIT' },
      });
      expect(patchRes.statusCode).toBe(204);

      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/packages/alice/meta-pkg',
        headers: gatewayHeaders(),
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().meta).toMatchObject({ description: 'after update', keywords: ['cli'], license: 'MIT' });

      // 3. Capacity exhaustion returns HTTP 507 REGISTRY_CAPACITY_EXCEEDED with hint and no persisted blob
      const bigEntries = makeValidTarball({ name: 'cap-pkg', version: '1.0.0', identity: '@bob/cap-pkg' }, 'plugin', 'x'.repeat(5000));
      const capPayload = publishMultipartBody(bigEntries, {
        meta: { name: 'cap-pkg', version: '1.0.0', identity: '@bob/cap-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      // Build a valid tarball > 4096 compressed bytes using pseudo-random buffer
      const bigTar = await (async () => {
        const { randomBytes } = await import('node:crypto');
        const payload = randomBytes(4500).toString('hex');
        return makeValidTarball({ name: 'cap-pkg', version: '1.0.0', identity: '@bob/cap-pkg' }, 'plugin', payload);
      })();
      expect(bigTar.length).toBeGreaterThan(4096);
      const realCapPayload = publishMultipartBody(bigTar, {
        meta: { name: 'cap-pkg', version: '1.0.0', identity: '@bob/cap-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
      });
      void capPayload;
      const capRes = await app.inject({
        method: 'POST',
        url: '/api/v1/packages/publish',
        payload: realCapPayload.payload,
        headers: {
          ...gatewayHeaders({ namespaceId: 'user:t1:bob' }),
          'x-author-handle': 'bob',
          'content-type': `multipart/form-data; boundary=${realCapPayload.boundary}`,
        },
      });
      expect(capRes.statusCode).toBe(507);
      expect(capRes.json()).toMatchObject({ code: 'REGISTRY_CAPACITY_EXCEEDED' });
      expect(capRes.json().hint).toBeTruthy();
      expect(await registry.getEntry('bob', 'cap-pkg')).toBeNull();
    } finally {
      await app.close();
    }
  });
});
