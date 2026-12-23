import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { RegistrySnapshot } from '@kb-labs/plugin-contracts';
import { buildStudioRegistry, registerPluginRegistryRoutes } from '../plugin-registry-routes.js';

function emptySnapshot(): RegistrySnapshot {
  return {
    schema: 'kb.registry/2',
    rev: 1,
    version: '1.0.0',
    generatedAt: '2026-11-24T00:00:00.000Z',
    partial: false,
    stale: false,
    source: { cwd: '/workspace' },
    plugins: [],
    manifests: [],
    observations: [],
    requestIdentity: 'test',
    inputFingerprint: 'test',
    ts: 0,
  };
}

describe('plugin registry routes', () => {
  let app: FastifyInstance | undefined;
  let root: string | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    if (root) { await rm(root, { recursive: true, force: true }); }
    root = undefined;
  });

  it('returns a valid empty Studio registry and an empty plugin catalog', async () => {
    app = Fastify();
    await registerPluginRegistryRoutes(app, { apiBasePath: '/api/v1', getSnapshot: emptySnapshot });

    const studio = await app.inject({ method: 'GET', url: '/api/v1/studio/registry' });
    expect(studio.statusCode).toBe(200);
    expect(studio.json()).toMatchObject({
      schema: 'kb.studio/2',
      schemaVersion: 2,
      plugins: [],
    });

    const catalog = await app.inject({ method: 'GET', url: '/api/v1/plugins/registry' });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json()).toMatchObject({ manifests: [], apiBasePath: '/api/v1' });

  });

  it('projects a Studio manifest and serves its widget bundle through the registered URL', async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-plugin-registry-'));
    const pluginRoot = join(root, 'plugin');
    const widgetsDir = join(pluginRoot, 'dist', 'widgets');
    await mkdir(widgetsDir, { recursive: true });
    await writeFile(join(widgetsDir, 'remoteEntry.js'), 'globalThis.fixtureRemote = true;');

    const snapshot = emptySnapshot();
    snapshot.manifests.push({
      pluginId: '@kb-labs/test-plugin',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/test-plugin',
        version: '1.2.3',
        display: { name: 'Test Plugin' },
        studio: {
          version: 2,
          remoteName: 'testPlugin',
          panel: { entry: './Panel', attentionEntry: './Attention' },
          navigation: { section: 'delivery' },
          pages: [{ id: 'test.home', title: 'Test', route: '/p/test', entry: './Test', queryKeys: ['filter'] }],
          menus: [{ id: 'test', label: 'Test', target: 'test.home' }],
        },
      },
      pluginRoot,
      source: { kind: 'local', path: pluginRoot },
      packageName: '@kb-labs/test-plugin',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(pluginRoot, 'manifest.json'),
      manifestKind: 'static',
    });

    app = Fastify();
    await registerPluginRegistryRoutes(app, { apiBasePath: '/api/v1', getSnapshot: () => snapshot });

    const studioRegistry = buildStudioRegistry(snapshot);
    expect(studioRegistry.plugins[0]).toMatchObject({
      pluginId: '@kb-labs/test-plugin',
      displayName: 'Test Plugin',
      pluginVersion: '1.2.3',
      remoteName: 'testPlugin',
      navigation: { section: 'delivery' },
      panel: { entry: './Panel', attentionEntry: './Attention' },
      pages: [{ id: 'test.home', route: '/p/test', queryKeys: ['filter'] }],
    });
    expect('widgetBundleDir' in studioRegistry.plugins[0]!).toBe(false);

    const studioResponse = await app.inject({ method: 'GET', url: '/api/v1/studio/registry' });
    expect(studioResponse.statusCode).toBe(200);
    expect(studioResponse.json().plugins[0].navigation).toEqual({ section: 'delivery' });

    const widgetUrl = studioRegistry.plugins[0]!.remoteEntryUrl;
    const widget = await app.inject({ method: 'GET', url: widgetUrl });
    expect(widget.statusCode).toBe(200);
    expect(widget.headers['content-type']).toContain('javascript');
    expect(widget.body).toContain('fixtureRemote');
  });

  it('rejects widget symlinks that resolve outside the bundle root', async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-plugin-registry-'));
    const pluginRoot = join(root, 'plugin');
    const widgetsDir = join(pluginRoot, 'dist', 'widgets');
    const secretPath = join(root, 'outside.js');
    await mkdir(widgetsDir, { recursive: true });
    await writeFile(secretPath, 'outside bundle');
    await symlink(secretPath, join(widgetsDir, 'escape.js'));

    const snapshot = emptySnapshot();
    snapshot.manifests.push({
      pluginId: '@kb-labs/test-plugin',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/test-plugin',
        version: '1.2.3',
        studio: { version: 2, remoteName: 'testPlugin', pages: [], menus: [] },
      },
      pluginRoot,
      source: { kind: 'local', path: pluginRoot },
      packageName: '@kb-labs/test-plugin',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(pluginRoot, 'manifest.json'),
      manifestKind: 'static',
    });

    app = Fastify();
    await registerPluginRegistryRoutes(app, { apiBasePath: '/api/v1', getSnapshot: () => snapshot });

    const response = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/test-plugin/widgets/escape.js' });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('outside bundle');
  });

  it('rejects a widget bundle root that resolves outside the plugin package', async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-plugin-registry-'));
    const pluginRoot = join(root, 'plugin');
    const distDir = join(pluginRoot, 'dist');
    const outsideWidgets = join(root, 'outside-widgets');
    await mkdir(distDir, { recursive: true });
    await mkdir(outsideWidgets, { recursive: true });
    await writeFile(join(outsideWidgets, 'remoteEntry.js'), 'outside bundle');
    await symlink(outsideWidgets, join(distDir, 'widgets'));

    const snapshot = emptySnapshot();
    snapshot.manifests.push({
      pluginId: '@kb-labs/test-plugin',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/test-plugin',
        version: '1.2.3',
        studio: { version: 2, remoteName: 'testPlugin', pages: [], menus: [] },
      },
      pluginRoot,
      source: { kind: 'local', path: pluginRoot },
      packageName: '@kb-labs/test-plugin',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(pluginRoot, 'manifest.json'),
      manifestKind: 'static',
    });

    app = Fastify();
    await registerPluginRegistryRoutes(app, { apiBasePath: '/api/v1', getSnapshot: () => snapshot });

    const response = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/test-plugin/widgets/remoteEntry.js' });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('outside bundle');
  });

  it('rejects README symlinks that resolve outside the plugin package', async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-plugin-registry-'));
    const pluginRoot = join(root, 'plugin');
    await mkdir(pluginRoot, { recursive: true });
    const outsideReadme = join(root, 'outside.md');
    await writeFile(outsideReadme, 'outside package');
    await symlink(outsideReadme, join(pluginRoot, 'README.md'));

    const snapshot = emptySnapshot();
    snapshot.manifests.push({
      pluginId: '@kb-labs/test-plugin',
      manifest: { schema: 'kb.plugin/3', id: '@kb-labs/test-plugin', version: '1.2.3' },
      pluginRoot,
      source: { kind: 'local', path: pluginRoot },
      packageName: '@kb-labs/test-plugin',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(pluginRoot, 'manifest.json'),
      manifestKind: 'static',
    });

    app = Fastify();
    await registerPluginRegistryRoutes(app, { apiBasePath: '/api/v1', getSnapshot: () => snapshot });

    const response = await app.inject({ method: 'GET', url: '/api/v1/plugins/@kb-labs/test-plugin/readme' });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('outside package');
  });

  // case: S-402.2
  // case: S-402.9
  it('enforces Cache-Control: private, no-store, rejects unauthenticated GET/HEAD and project-less widget fetches, and revokes widget access immediately', async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-plugin-registry-rbac-'));
    const pluginRoot = join(root, 'demo-plain');
    const widgetsDir = join(pluginRoot, 'dist', 'widgets');
    await mkdir(widgetsDir, { recursive: true });
    await writeFile(join(widgetsDir, 'remoteEntry.js'), 'globalThis.demoPlainRemote = true;');
    await writeFile(join(widgetsDir, 'chunk-1.js'), 'export const c = 1;');
    await writeFile(join(widgetsDir, 'chunk-1.js.map'), '{"version":3}');

    const snapshot = emptySnapshot();
    snapshot.manifests.push({
      pluginId: '@kb-labs/demo-plain',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/demo-plain',
        version: '1.0.0',
        studio: {
          version: 2,
          remoteName: 'demoPlainPlugin',
          pages: [{ id: 'demo.home', title: 'Demo', route: '/p/demo-plain', entry: './Home' }],
          menus: [{ id: 'demo.menu', label: 'Demo Plain', target: 'demo.home' }],
        },
      },
      pluginRoot,
      source: { kind: 'local', path: pluginRoot },
      packageName: '@kb-labs/demo-plain',
      scope: 'project',
      origin: 'workspace',
      manifestPath: join(pluginRoot, 'manifest.json'),
      manifestKind: 'static',
    });

    let alicePermissions: string[] = ['plugin:@kb-labs/demo-plain:access'];

    app = Fastify();
    await registerPluginRegistryRoutes(app, {
      apiBasePath: '/api/v1',
      widgetsBasePath: '/api/v1/plugins',
      widgetsPublicBasePath: '/api/v1/projects/project-alpha/rest/plugins',
      getSnapshot: () => snapshot,
      securedMode: true,
      resolveCaller: (req) => {
        if (req.headers.authorization !== 'Bearer dev-alice') {
          return { authenticated: false, mode: 'secured', securedMode: true, permissions: [] };
        }
        return {
          authenticated: true,
          mode: 'secured',
          securedMode: true,
          permissions: alicePermissions,
        };
      },
    });

    // (a) Unauthenticated GET and HEAD are rejected with 401 and Cache-Control: private, no-store
    for (const method of ['GET', 'HEAD'] as const) {
      for (const url of [
        '/api/v1/studio/registry',
        '/api/v1/plugins/registry',
        '/api/v1/plugins/@kb-labs/demo-plain/widgets/remoteEntry.js',
        '/api/v1/plugins/@kb-labs/demo-plain/widgets/chunk-1.js',
        '/api/v1/plugins/@kb-labs/demo-plain/widgets/chunk-1.js.map',
      ]) {
        const res = await app.inject({ method, url });
        expect(res.statusCode, `${method} ${url}`).toBe(401);
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
    }

    // Allowed fetch as dev-alice carries Cache-Control: private, no-store
    const allowedRegistry = await app.inject({
      method: 'GET',
      url: '/api/v1/studio/registry',
      headers: { authorization: 'Bearer dev-alice' },
    });
    expect(allowedRegistry.statusCode).toBe(200);
    expect(allowedRegistry.headers['cache-control']).toBe('private, no-store');
    expect(allowedRegistry.json().plugins).toHaveLength(1);

    for (const file of ['remoteEntry.js', 'chunk-1.js', 'chunk-1.js.map']) {
      const asset = await app.inject({
        method: 'GET',
        url: `/api/v1/plugins/@kb-labs/demo-plain/widgets/${file}`,
        headers: { authorization: 'Bearer dev-alice' },
      });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers['cache-control']).toBe('private, no-store');
    }

    // (c) Immediate revocation denies registry listing and GET/HEAD widget fetches
    alicePermissions = ['workflows:write'];

    const revokedRegistry = await app.inject({
      method: 'GET',
      url: '/api/v1/studio/registry',
      headers: { authorization: 'Bearer dev-alice' },
    });
    expect(revokedRegistry.statusCode).toBe(200);
    expect(revokedRegistry.headers['cache-control']).toBe('private, no-store');
    expect(revokedRegistry.json().plugins).toEqual([]);

    for (const method of ['GET', 'HEAD'] as const) {
      const revokedWidget = await app.inject({
        method,
        url: '/api/v1/plugins/@kb-labs/demo-plain/widgets/remoteEntry.js',
        headers: { authorization: 'Bearer dev-alice' },
      });
      expect(revokedWidget.statusCode).toBe(403);
      expect(revokedWidget.headers['cache-control']).toBe('private, no-store');
    }

    // (b) Project-less widget route in secured mode fails closed even for authenticated callers
    const projectlessApp = Fastify();
    try {
      await registerPluginRegistryRoutes(projectlessApp, {
        apiBasePath: '/api/v1',
        getSnapshot: () => snapshot,
        securedMode: true,
        denyWidgetsInSecuredMode: true,
        resolveCaller: () => ({
          authenticated: true,
          mode: 'secured',
          securedMode: true,
          permissions: ['*'],
        }),
      });
      const projectlessRes = await projectlessApp.inject({
        method: 'GET',
        url: '/plugins/@kb-labs/demo-plain/widgets/remoteEntry.js',
      });
      expect(projectlessRes.statusCode).toBe(403);
      expect(projectlessRes.headers['cache-control']).toBe('private, no-store');
    } finally {
      await projectlessApp.close();
    }
  });

  // case: S-403.4
  it('filters Studio registry pages, nested menus (ancestor parentId walk), and panel by requiredPermissions', () => {
    const snapshot = emptySnapshot();
    snapshot.manifests.push({
      pluginId: '@acme/release-pro',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@acme/release-pro',
        version: '2.0.0',
        studio: {
          version: 2,
          remoteName: 'releasePro',
          panel: {
            entry: './ReleasePanel',
            requiredPermissions: ['force-push'],
          },
          pages: [
            { id: 'release.overview', title: 'Overview', route: '/p/release', entry: './Overview' },
            {
              id: 'release.approvals',
              title: 'Approvals',
              route: '/p/release/approvals',
              entry: './Approvals',
              requiredPermissions: ['approve-prod'],
            },
          ],
          menus: [
            { id: 'menu.overview', label: 'Release', target: 'release.overview' },
            {
              id: 'menu.admin',
              label: 'Prod Gates',
              target: 'release.overview',
              requiredPermissions: ['approve-prod'],
            },
            {
              id: 'menu.admin.child',
              label: 'Nested Under Gated Parent',
              parentId: 'menu.admin',
              target: 'release.overview',
            },
            {
              id: 'menu.approvals.link',
              label: 'Direct Link to Gated Page',
              target: 'release.approvals',
            },
          ],
        },
      },
      pluginRoot: '/plugins/release-pro',
      source: { kind: 'local', path: '/plugins/release-pro' },
      packageName: '@acme/release-pro',
      scope: 'project',
      origin: 'workspace',
      manifestPath: '/plugins/release-pro/manifest.json',
      manifestKind: 'static',
    });

    // dev-alice has only Tier-1 access
    const aliceView = buildStudioRegistry(snapshot, '/plugins', [
      'plugin:@acme/release-pro:access',
      'plugin:@acme/audit-helper:approve-prod', // foreign namespace must NOT satisfy @acme/release-pro
    ]);
    expect(aliceView.plugins).toHaveLength(1);
    expect(aliceView.plugins[0]?.pages.map((p) => p.id)).toEqual(['release.overview']);
    expect(aliceView.plugins[0]?.menus.map((m) => m.id)).toEqual(['menu.overview']);
    expect(aliceView.plugins[0]?.panel).toBeUndefined();

    // lead-dana has Tier-1 + approve-prod + force-push
    const danaView = buildStudioRegistry(snapshot, '/plugins', [
      'plugin:@acme/release-pro:access',
      'plugin:@acme/release-pro:approve-prod',
      'plugin:@acme/release-pro:force-push',
    ]);
    expect(danaView.plugins[0]?.pages.map((p) => p.id)).toEqual([
      'release.overview',
      'release.approvals',
    ]);
    expect(danaView.plugins[0]?.menus.map((m) => m.id)).toEqual([
      'menu.overview',
      'menu.admin',
      'menu.admin.child',
      'menu.approvals.link',
    ]);
    expect(danaView.plugins[0]?.panel).toMatchObject({ entry: './ReleasePanel' });
  });
});
