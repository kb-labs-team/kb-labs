import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { IEntityRegistry, ManifestV3, RegistrySnapshot } from '@kb-labs/plugin-contracts';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import { registerEnvelopeMiddleware } from '../../middleware/envelope.js';
import { registerPluginSnapshotRoutes } from '../plugins.js';

const { getConfigMock } = vi.hoisted(() => ({
  getConfigMock: vi.fn<(_section: string) => Promise<unknown>>(async () => undefined),
}));

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    executionBackend: { type: 'mock-backend' },
    config: { getConfig: getConfigMock },
    shutdown: vi.fn().mockResolvedValue(undefined),
    logger: {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn().mockReturnThis(),
    },
  },
}));

const BASE_CONFIG: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: { origins: [], allowCredentials: true, profile: 'dev' },
  plugins: [],
  mockMode: false,
  timeouts: { requestTimeout: 30_000, bodyLimit: 10_485_760 },
};

describe('REST Studio & Plugin Registry RBAC and Authenticated Widgets (ADR-0063 §5)', () => {
  const internalSecret = 'rest-registry-rbac-secret';
  let app: ReturnType<typeof Fastify> | undefined;
  let tempRoot: string | undefined;

  beforeEach(() => {
    getConfigMock.mockReset();
    getConfigMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await app?.close();
    app = undefined;
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  // case: S-402.2
  // case: S-402.9
  // case: S-403.4
  it('filters /studio/registry per caller and protects widget assets with 401/403 and Cache-Control: private, no-store', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'rest-plugin-rbac-'));
    const demoRoot = path.join(tempRoot, 'demo-plain');
    const releaseRoot = path.join(tempRoot, 'release-pro');
    await mkdir(path.join(demoRoot, 'dist', 'widgets'), { recursive: true });
    await mkdir(path.join(releaseRoot, 'dist', 'widgets'), { recursive: true });
    await writeFile(path.join(demoRoot, 'dist', 'widgets', 'remoteEntry.js'), '/* demo remote */');
    await writeFile(path.join(releaseRoot, 'dist', 'widgets', 'remoteEntry.js'), '/* release remote */');
    await writeFile(path.join(demoRoot, 'README.md'), '# Demo Plain');

    const demoManifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/demo-plain',
      version: '1.0.0',
      studio: {
        version: 2,
        remoteName: 'demoPlain',
        pages: [{ id: 'demo.home', title: 'Demo', route: '/p/demo-plain', entry: './Home' }],
        menus: [{ id: 'demo.menu', label: 'Demo', target: 'demo.home' }],
      },
    };
    const releaseManifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@acme/release-pro',
      version: '2.0.0',
      studio: {
        version: 2,
        remoteName: 'releasePro',
        panel: { entry: './Panel', requiredPermissions: ['force-push'] },
        pages: [
          { id: 'rel.plan', title: 'Plan', route: '/p/release', entry: './Plan' },
          {
            id: 'rel.approve',
            title: 'Approve',
            route: '/p/release/approve',
            entry: './Approve',
            requiredPermissions: ['approve-prod'],
          },
        ],
        menus: [
          { id: 'rel.menu.plan', label: 'Plan', target: 'rel.plan' },
          {
            id: 'rel.menu.approve',
            label: 'Approve',
            target: 'rel.approve',
            requiredPermissions: ['approve-prod'],
          },
        ],
      },
    };

    const snapshot: RegistrySnapshot = {
      schema: 'kb.registry/2',
      rev: 1,
      version: '1.0.0',
      generatedAt: new Date().toISOString(),
      partial: false,
      stale: false,
      source: { cwd: tempRoot, platformVersion: 'test' },
      plugins: [],
      observations: [],
      inputFingerprint: '',
      requestIdentity: 'test',
      ts: Date.now(),
      manifests: [
        {
          pluginId: demoManifest.id,
          manifest: demoManifest,
          pluginRoot: demoRoot,
          source: { kind: 'local', path: demoRoot },
          packageName: demoManifest.id,
          scope: 'project',
          origin: 'workspace',
          manifestPath: path.join(demoRoot, 'manifest.json'),
          manifestKind: 'static',
        },
        {
          pluginId: releaseManifest.id,
          manifest: releaseManifest,
          pluginRoot: releaseRoot,
          source: { kind: 'local', path: releaseRoot },
          packageName: releaseManifest.id,
          scope: 'project',
          origin: 'workspace',
          manifestPath: path.join(releaseRoot, 'manifest.json'),
          manifestKind: 'static',
        },
      ],
    };

    const registry = { snapshot: () => snapshot } as unknown as IEntityRegistry;
    const server = Fastify({ logger: false });
    app = server;
    registerEnvelopeMiddleware(server, BASE_CONFIG);
    await registerPluginSnapshotRoutes(server as unknown as FastifyInstance, BASE_CONFIG, registry, 'project-beta');

    // Unauthenticated GET and HEAD are rejected with 401 and private, no-store
    for (const method of ['GET', 'HEAD'] as const) {
      const unauthWidget = await server.inject({
        method,
        url: '/api/v1/plugins/@kb-labs/demo-plain/widgets/remoteEntry.js',
      });
      expect(unauthWidget.statusCode).toBe(401);
      expect(unauthWidget.headers['cache-control']).toBe('private, no-store');
    }

    // dev-alice on project-beta lacks plugin:@kb-labs/demo-plain:access and holds only Tier-1 on @acme/release-pro
    const aliceBetaHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId: 'dev-alice',
        namespaceId: 'acme',
        projectId: 'project-beta',
        tier: 'pro',
        policyRevision: 2,
        permissions: ['plugin:@acme/release-pro:access', 'workflows:write'],
      },
      internalSecret,
    );

    const betaStudio = await server.inject({
      method: 'GET',
      url: '/api/v1/studio/registry',
      headers: aliceBetaHeaders,
    });
    expect(betaStudio.statusCode).toBe(200);
    expect(betaStudio.headers['cache-control']).toBe('private, no-store');
    const studioPlugins = betaStudio.json().data.plugins as Array<{
      pluginId: string;
      pages: Array<{ id: string }>;
      menus: Array<{ id: string }>;
      panel?: unknown;
    }>;
    expect(studioPlugins.map((p) => p.pluginId)).toEqual(['@acme/release-pro']);
    expect(studioPlugins[0]?.pages.map((p) => p.id)).toEqual(['rel.plan']);
    expect(studioPlugins[0]?.menus.map((m) => m.id)).toEqual(['rel.menu.plan']);
    expect(studioPlugins[0]?.panel).toBeUndefined();

    // Widget bundle and README for @kb-labs/demo-plain under project-beta return 403 KB_AUTH_FORBIDDEN
    const deniedWidget = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/@kb-labs/demo-plain/widgets/remoteEntry.js',
      headers: aliceBetaHeaders,
    });
    expect(deniedWidget.statusCode).toBe(403);
    expect(deniedWidget.headers['cache-control']).toBe('private, no-store');
    expect(deniedWidget.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'plugin:@kb-labs/demo-plain:access' },
      },
    });

    const deniedReadme = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/@kb-labs/demo-plain/readme',
      headers: aliceBetaHeaders,
    });
    expect(deniedReadme.statusCode).toBe(403);
    expect(deniedReadme.headers['cache-control']).toBe('private, no-store');

    // Allowed widget bundle for @acme/release-pro succeeds with private, no-store
    const allowedWidget = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/@acme/release-pro/widgets/remoteEntry.js',
      headers: aliceBetaHeaders,
    });
    expect(allowedWidget.statusCode).toBe(200);
    expect(allowedWidget.headers['cache-control']).toBe('private, no-store');
    expect(allowedWidget.body).toContain('release remote');
  });
});
