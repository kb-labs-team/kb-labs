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

    // case: S-477.5 — headless attention-only panel (no panel.entry) serializes cleanly
    snapshot.manifests[0]!.manifest.studio = {
      ...snapshot.manifests[0]!.manifest.studio!,
      panel: { attentionEntry: './Attention' },
    };
    const headlessStudioResponse = await app.inject({ method: 'GET', url: '/api/v1/studio/registry' });
    expect(headlessStudioResponse.statusCode).toBe(200);
    expect(headlessStudioResponse.json().plugins[0].panel).toEqual({ attentionEntry: './Attention' });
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

  // case: S-397.9
  it('computes i18n revision from dictionary bytes independently of remoteEntry.js', async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-i18n-rev-'));
    const pluginRoot = join(root, 'plugin');
    const widgetsDir = join(pluginRoot, 'dist', 'widgets');
    const localesDir = join(pluginRoot, 'dist', 'locales');
    await mkdir(widgetsDir, { recursive: true });
    await mkdir(localesDir, { recursive: true });
    await writeFile(join(widgetsDir, 'remoteEntry.js'), 'globalThis.revRemote = true;');
    await writeFile(join(localesDir, 'ru.json'), JSON.stringify({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: { display: { name: 'Опс v1' } },
      ui: { title: 'Первая версия' },
    }));

    const snapshot = emptySnapshot();
    snapshot.manifests.push({
      pluginId: '@kb-labs/ops',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/ops',
        version: '0.1.0',
        display: { name: 'Ops Monitor' },
        i18n: { locales: ['ru'] },
        studio: { version: 2, remoteName: 'opsPlugin', pages: [], menus: [] },
      },
      pluginRoot,
      source: { kind: 'local', path: pluginRoot },
      packageName: '@kb-labs/ops',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(pluginRoot, 'manifest.json'),
      manifestKind: 'static',
    });

    const first = buildStudioRegistry(snapshot);
    expect(first.plugins[0]?.i18n?.locales).toEqual(['ru']);
    const firstRev = first.plugins[0]?.i18n?.revision;
    expect(firstRev).toBeTruthy();

    await writeFile(join(localesDir, 'ru.json'), JSON.stringify({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: { display: { name: 'Опс v2' } },
      ui: { title: 'Вторая версия' },
    }));

    const second = buildStudioRegistry(snapshot);
    expect(second.plugins[0]?.i18n?.revision).not.toBe(firstRev);
    expect(second.plugins[0]?.remoteEntryUrl).toBe(first.plugins[0]?.remoteEntryUrl);
  });

  // case: S-397.4
  // case: S-397.6
  // case: S-397.8
  it('serves aggregated manifest bundle (including headless) and strips KB_* / symlink escapes on per-plugin route', async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-i18n-routes-'));
    const pluginRoot = join(root, 'plugin');
    const localesDir = join(pluginRoot, 'dist', 'locales');
    await mkdir(localesDir, { recursive: true });
    await writeFile(join(localesDir, 'ru.json'), JSON.stringify({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: { display: { name: 'Хедлесс' } },
      ui: { hello: 'Привет' },
      errors: {
        KB_AUTH_REQUIRED: { message: 'hijack' },
        OPS_FAIL: { message: 'Ошибка', hint: 'Повторите' },
      },
    }));

    const brokenRoot = join(root, 'broken');
    const brokenLocales = join(brokenRoot, 'dist', 'locales');
    await mkdir(brokenLocales, { recursive: true });
    await writeFile(join(brokenLocales, 'ru.json'), '{not valid json');

    const outsideSecret = join(root, 'secret.json');
    await writeFile(outsideSecret, JSON.stringify({ schema: 'kb.plugin-i18n/1', locale: 'de', ui: { s: 'leak' } }));
    await symlink(outsideSecret, join(localesDir, 'de.json'));

    const snapshot = emptySnapshot();
    snapshot.manifests.push({
      pluginId: '@kb-labs/headless',
      manifest: { schema: 'kb.plugin/3', id: '@kb-labs/headless', version: '1.0.0', i18n: { locales: ['ru', 'de'] } },
      pluginRoot,
      source: { kind: 'local', path: pluginRoot },
      packageName: '@kb-labs/headless',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(pluginRoot, 'manifest.json'),
      manifestKind: 'static',
    });
    snapshot.manifests.push({
      pluginId: '@kb-labs/broken',
      manifest: { schema: 'kb.plugin/3', id: '@kb-labs/broken', version: '1.0.0', i18n: { locales: ['ru'] } },
      pluginRoot: brokenRoot,
      source: { kind: 'local', path: brokenRoot },
      packageName: '@kb-labs/broken',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(brokenRoot, 'manifest.json'),
      manifestKind: 'static',
    });

    app = Fastify();
    await registerPluginRegistryRoutes(app, { apiBasePath: '/api/v1', getSnapshot: () => snapshot });

    const bundleRes = await app.inject({ method: 'GET', url: '/api/v1/studio/i18n/ru.json' });
    expect(bundleRes.statusCode).toBe(200);
    const bundle = bundleRes.json();
    expect(bundle.plugins['@kb-labs/headless'].manifest.display.name).toBe('Хедлесс');
    expect(bundle.plugins['@kb-labs/broken']).toBeUndefined();

    const dictRes = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/headless/locales/ru.json' });
    expect(dictRes.statusCode).toBe(200);
    const dict = dictRes.json();
    expect(dict.ui.hello).toBe('Привет');
    expect(dict.errors.OPS_FAIL.message).toBe('Ошибка');
    expect(dict.errors.KB_AUTH_REQUIRED).toBeUndefined();

    const escapeRes = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/headless/locales/de.json' });
    expect(escapeRes.statusCode).toBe(404);
    expect(escapeRes.body).not.toContain('leak');

    const badLocaleRes = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/headless/locales/bad_tag.json' });
    expect(badLocaleRes.statusCode).toBe(400);
  });

  // case: S-397.13
  it('merges project-scoped .kb/i18n/plugins overlays over bundled and legacy plugins, bumps revision, strips KB_*, and rejects symlink escapes', async () => {
    root = await mkdtemp(join(tmpdir(), 'kb-i18n-override-'));
    const pluginRoot = join(root, 'ops-plugin');
    const widgetsDir = join(pluginRoot, 'dist', 'widgets');
    const localesDir = join(pluginRoot, 'dist', 'locales');
    await mkdir(widgetsDir, { recursive: true });
    await mkdir(localesDir, { recursive: true });
    await writeFile(join(widgetsDir, 'remoteEntry.js'), 'globalThis.opsRemote = true;');
    await writeFile(join(localesDir, 'ru.json'), JSON.stringify({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: {
        display: { name: 'Базовый Ops', description: 'Базовое описание' },
        menus: { ops: { label: 'Инфраструктура' } },
      },
      ui: { title: 'База', untouched: 'Сохранено' },
      errors: { OPS_ERR: { message: 'Базовая ошибка', hint: 'Базовая подсказка' } },
    }));

    const legacyRoot = join(root, 'legacy-plugin');
    const legacyWidgetsDir = join(legacyRoot, 'dist', 'widgets');
    await mkdir(legacyWidgetsDir, { recursive: true });
    await writeFile(join(legacyWidgetsDir, 'remoteEntry.js'), 'globalThis.legacyRemote = true;');

    const overridesDir = join(root, '.kb', 'i18n', 'plugins');
    const opsOverrideDir = join(overridesDir, '@kb-labs/ops');
    const legacyOverrideDir = join(overridesDir, '@kb-labs/legacy');
    await mkdir(opsOverrideDir, { recursive: true });
    await mkdir(legacyOverrideDir, { recursive: true });

    const snapshot = emptySnapshot();
    snapshot.source = { cwd: root };
    snapshot.manifests.push({
      pluginId: '@kb-labs/ops',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/ops',
        version: '1.0.0',
        display: { name: 'Ops Monitor' },
        i18n: { locales: ['ru'] },
        studio: { version: 2, remoteName: 'opsPlugin', pages: [], menus: [] },
      },
      pluginRoot,
      source: { kind: 'local', path: pluginRoot },
      packageName: '@kb-labs/ops',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(pluginRoot, 'manifest.json'),
      manifestKind: 'static',
    });
    snapshot.manifests.push({
      pluginId: '@kb-labs/legacy',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/legacy',
        version: '1.0.0',
        display: { name: 'Legacy Plugin' },
        studio: { version: 2, remoteName: 'legacyPlugin', pages: [], menus: [] },
      },
      pluginRoot: legacyRoot,
      source: { kind: 'local', path: legacyRoot },
      packageName: '@kb-labs/legacy',
      scope: 'platform',
      origin: 'workspace',
      manifestPath: join(legacyRoot, 'manifest.json'),
      manifestKind: 'static',
    });

    const beforeReg = buildStudioRegistry(snapshot);
    const opsBaseRev = beforeReg.plugins.find((p) => p.pluginId === '@kb-labs/ops')?.i18n?.revision;
    expect(opsBaseRev).toBeTruthy();
    expect(beforeReg.plugins.find((p) => p.pluginId === '@kb-labs/legacy')?.i18n).toBeUndefined();

    // Add valid overlay for ops + legacy + symlink escape for de.json
    await writeFile(join(opsOverrideDir, 'ru.json'), JSON.stringify({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: { display: { name: 'Кастомный Ops' } },
      ui: { title: 'Переопределено' },
      errors: {
        KB_AUTH_REQUIRED: { message: 'hijack' },
        OPS_ERR: { message: 'Кастомная ошибка' },
      },
    }));
    await writeFile(join(legacyOverrideDir, 'ru.json'), JSON.stringify({
      schema: 'kb.plugin-i18n/1',
      locale: 'ru',
      manifest: { display: { name: 'Русский Legacy' } },
      ui: { heading: 'Привет из оверлея' },
    }));
    const outsideSecret = join(root, 'outside-overlay.json');
    await writeFile(outsideSecret, JSON.stringify({ schema: 'kb.plugin-i18n/1', locale: 'de', ui: { secret: 'leak' } }));
    await symlink(outsideSecret, join(legacyOverrideDir, 'de.json'));

    const afterReg = buildStudioRegistry(snapshot);
    const opsAfter = afterReg.plugins.find((p) => p.pluginId === '@kb-labs/ops');
    const legacyAfter = afterReg.plugins.find((p) => p.pluginId === '@kb-labs/legacy');
    expect(opsAfter?.i18n?.revision).not.toBe(opsBaseRev);
    expect(legacyAfter?.i18n?.locales).toEqual(['ru']);

    app = Fastify();
    await registerPluginRegistryRoutes(app, { apiBasePath: '/api/v1', getSnapshot: () => snapshot });

    const bundleRes = await app.inject({ method: 'GET', url: '/api/v1/studio/i18n/ru.json' });
    expect(bundleRes.statusCode).toBe(200);
    const bundle = bundleRes.json();
    expect(bundle.plugins['@kb-labs/ops'].manifest.display.name).toBe('Кастомный Ops');
    expect(bundle.plugins['@kb-labs/ops'].manifest.display.description).toBe('Базовое описание');
    expect(bundle.plugins['@kb-labs/legacy'].manifest.display.name).toBe('Русский Legacy');

    const opsDictRes = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/ops/locales/ru.json' });
    expect(opsDictRes.statusCode).toBe(200);
    const opsDict = opsDictRes.json();
    expect(opsDict.ui.title).toBe('Переопределено');
    expect(opsDict.ui.untouched).toBe('Сохранено');
    expect(opsDict.errors.OPS_ERR).toEqual({ message: 'Кастомная ошибка', hint: 'Базовая подсказка' });
    expect(opsDict.errors.KB_AUTH_REQUIRED).toBeUndefined();

    const legacyDictRes = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/legacy/locales/ru.json' });
    expect(legacyDictRes.statusCode).toBe(200);
    expect(legacyDictRes.json().ui.heading).toBe('Привет из оверлея');

    const escapeRes = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/legacy/locales/de.json' });
    expect(escapeRes.statusCode).toBe(404);
    expect(escapeRes.body).not.toContain('leak');

    // Malformed override JSON is ignored safely; bundled dictionary keeps serving.
    await writeFile(join(opsOverrideDir, 'ru.json'), '{broken');
    const fallbackRes = await app.inject({ method: 'GET', url: '/plugins/@kb-labs/ops/locales/ru.json' });
    expect(fallbackRes.statusCode).toBe(200);
    expect(fallbackRes.json().ui.title).toBe('База');
  });
});
