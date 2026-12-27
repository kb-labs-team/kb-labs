import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk';
import {
  getHandlerWorkspaceMode,
  validateManifest,
} from '@kb-labs/sdk/contracts';
import { InMemoryCache } from '@kb-labs/sdk/adapters';
import { manifest } from '../manifest.js';
import {
  PREVIEW_BASE_PATH,
  PREVIEW_DEFAULT_DOMAIN,
  PREVIEW_DEFAULT_HOST,
  PREVIEW_DEFAULT_TTL_MINUTES,
  PREVIEW_ROUTES,
  PreviewValidationError,
  buildPreviewUrl,
  validateStartPreviewInput,
} from '../contracts/index.js';
import {
  PreviewNotFoundError,
  PreviewStore,
  createHttpPreviewGatewayBridge,
  createProjectPreviewStore,
  getPreviewStoreFilePath,
} from '../core/preview-store.js';
import startCommand from '../commands/start.js';
import listCommand from '../commands/list.js';
import stopCommand from '../commands/stop.js';
import startRestHandler from '../rest/start.js';
import listRestHandler from '../rest/list.js';
import stopRestHandler from '../rest/stop.js';
import startWorkflowHandler from '../workflows/start.js';
import stopWorkflowHandler from '../workflows/stop.js';
import {
  buildPreviewPageDescriptor,
  toPreviewTunnelView,
} from '../studio/preview-page.js';

describe('@kb-labs/preview plugin (S-424.1)', () => {
  const tempDirs: string[] = [];

  function makeTempCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kb-preview-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // case: S-424.1
  it('declares a valid ManifestV3 with delivery navigation and workspace: none on every handler', () => {
    const validation = validateManifest(manifest);
    expect(validation).toEqual({ valid: true, errors: [] });

    expect(manifest.schema).toBe('kb.plugin/3');
    expect(manifest.id).toBe('@kb-labs/preview');
    expect(manifest.i18n?.locales).toEqual(['en', 'ru']);
    expect(manifest.studio?.navigation?.section).toBe('delivery');
    expect(manifest.studio?.pages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'preview.overview',
          title: 'Preview',
          route: '/p/preview',
        }),
      ]),
    );
    expect(manifest.rest?.basePath).toBe(PREVIEW_BASE_PATH);

    for (const cmd of manifest.cli?.commands ?? []) {
      expect(cmd.workspace).toBe('none');
      expect(getHandlerWorkspaceMode(manifest, 'cli', cmd.path)).toBe('none');
    }

    for (const route of manifest.rest?.routes ?? []) {
      expect(route.workspace).toBe('none');
      expect(
        getHandlerWorkspaceMode(manifest, 'rest', `${route.method} ${route.path}`),
      ).toBe('none');
    }

    for (const wf of manifest.workflows?.handlers ?? []) {
      expect(wf.workspace).toBe('none');
      expect(getHandlerWorkspaceMode(manifest, 'workflow', wf.id)).toBe('none');
    }

    expect(manifest.cli?.commands?.length).toBeGreaterThanOrEqual(3);
    expect(manifest.rest?.routes?.length).toBe(3);
    expect(manifest.workflows?.handlers?.length).toBe(2);
  });

  // case: S-424.1
  it('builds isolated HTTPS preview URLs and applies safe defaults', () => {
    const validated = validateStartPreviewInput({ port: 3000 });
    expect(validated).toEqual({
      port: 3000,
      host: PREVIEW_DEFAULT_HOST,
      ttlMinutes: PREVIEW_DEFAULT_TTL_MINUTES,
      path: '/',
      name: 'preview-3000',
      previewDomain: PREVIEW_DEFAULT_DOMAIN,
    });

    expect(buildPreviewUrl('app-abc123', 'Preview.Example.COM.')).toBe(
      'https://app-abc123.preview.example.com',
    );
  });

  // case: S-424.1
  it('rejects invalid ports, non-loopback hosts, invalid TTLs, and domains colliding with Studio', () => {
    expect(() => validateStartPreviewInput({ port: 0 })).toThrowError(PreviewValidationError);
    expect(() => validateStartPreviewInput({ port: 70000 })).toThrowError(PreviewValidationError);
    expect(() => validateStartPreviewInput({ port: 3000.5 })).toThrowError(PreviewValidationError);

    for (const port of [5050, 5070, 7777, 7778, 7779, 6379, 9229, 5432, 27017, 6333]) {
      expect(() => validateStartPreviewInput({ port })).toThrowError(PreviewValidationError);
    }
    for (const port of [3000, 5173, 8080]) {
      expect(validateStartPreviewInput({ port }).port).toBe(port);
    }

    try {
      validateStartPreviewInput({ port: 3000, host: '0.0.0.0' });
      expect.unreachable('Expected non-loopback host to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewValidationError);
      expect((error as PreviewValidationError).code).toBe('KB_HOST_EXPOSURE_REFUSED');
    }

    expect(() =>
      validateStartPreviewInput({ port: 3000, host: '192.168.1.10' }),
    ).toThrowError(PreviewValidationError);
    expect(() =>
      validateStartPreviewInput({ port: 3000, host: 'example.com' }),
    ).toThrowError(PreviewValidationError);

    expect(() =>
      validateStartPreviewInput({ port: 3000, ttlMinutes: 4 }),
    ).toThrowError(PreviewValidationError);
    expect(() =>
      validateStartPreviewInput({ port: 3000, ttlMinutes: 1441 }),
    ).toThrowError(PreviewValidationError);

    try {
      validateStartPreviewInput({
        port: 3000,
        previewDomain: 'studio.example.com',
        studioDomain: 'studio.example.com',
      });
      expect.unreachable('Expected Studio domain collision to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewValidationError);
      expect((error as PreviewValidationError).code).toBe('KB_HOST_EXPOSURE_REFUSED');
    }

    expect(() =>
      validateStartPreviewInput({
        port: 3000,
        previewDomain: 'app.studio.example.com',
        studioDomain: 'studio.example.com',
      }),
    ).toThrowError(PreviewValidationError);

    expect(() =>
      validateStartPreviewInput({
        port: 3000,
        previewDomain: 'example.com',
        studioDomain: 'studio.example.com',
      }),
    ).toThrowError(PreviewValidationError);

    // Compound multi-label public suffixes reject sibling subdomains sharing a registrable domain
    try {
      validateStartPreviewInput({
        port: 3000,
        previewDomain: 'pv.app.co.uk',
        studioDomain: 'studio.app.co.uk',
      });
      expect.unreachable('Expected co.uk registrable domain collision to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewValidationError);
      expect((error as PreviewValidationError).code).toBe('KB_HOST_EXPOSURE_REFUSED');
    }

    try {
      validateStartPreviewInput({
        port: 3000,
        previewDomain: 'pv.team.github.io',
        studioDomain: 'studio.team.github.io',
      });
      expect.unreachable('Expected github.io registrable domain collision to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewValidationError);
      expect((error as PreviewValidationError).code).toBe('KB_HOST_EXPOSURE_REFUSED');
    }

    expect(() =>
      validateStartPreviewInput({
        port: 3000,
        host: '::1',
        previewDomain: 'previews.kbpreview.dev',
        studioDomain: 'studio.example.com',
        path: '/health',
        ttlMinutes: 120,
      }),
    ).not.toThrow();

    expect(() =>
      validateStartPreviewInput({
        port: 3000,
        previewDomain: 'pv.other.github.io',
        studioDomain: 'studio.team.github.io',
      }),
    ).not.toThrow();
  });

  // case: S-424.1
  it('manages project-scoped start/list/get/stop lifecycle and expires tunnels after TTL', async () => {
    const cache = new InMemoryCache();
    let nowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const store = new PreviewStore(cache, {
      now: () => new Date(nowMs),
      defaultPreviewDomain: 'previews.kb.test',
    });

    const created = await store.start('proj-alpha', {
      port: 5173,
      name: 'Web App',
      ttlMinutes: 15,
    });
    expect(created.status).toBe('active');
    expect(created.projectId).toBe('proj-alpha');
    expect(created.targetHost).toBe('127.0.0.1');
    expect(created.targetPort).toBe(5173);
    expect(created.url).toMatch(/^https:\/\/[a-z0-9-]+\.previews\.kb\.test$/);
    expect(created.expiresAt).toBe('2026-12-25T10:15:00.000Z');

    // Other projects remain isolated
    expect(await store.list('proj-beta')).toEqual([]);
    expect(await store.get('proj-beta', created.id)).toBeNull();

    // Advance past TTL -> auto-transitions to expired
    nowMs += 16 * 60 * 1000;
    const listed = await store.list('proj-alpha');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe('expired');

    const fresh = await store.start('proj-alpha', { port: 8080, name: 'API', ttlMinutes: 60 });
    expect(fresh.status).toBe('active');

    const stopped = await store.stop('proj-alpha', fresh.id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.stoppedAt).toBeDefined();

    await expect(store.stop('proj-alpha', 'missing-id')).rejects.toBeInstanceOf(
      PreviewNotFoundError,
    );
  });

  // case: S-424.1
  it('persists tunnels across separate project store instances sharing a cwd', async () => {
    const cwd = makeTempCwd();
    const ctx1 = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-shared',
      cwd,
      host: 'cli',
      platform: { cache: new InMemoryCache() },
    });
    const ctx2 = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-shared',
      cwd,
      host: 'cli',
      platform: { cache: new InMemoryCache() },
    });

    const store1 = createProjectPreviewStore(ctx1, {
      defaultPreviewDomain: 'previews.kb.test',
    });
    const store2 = createProjectPreviewStore(ctx2, {
      defaultPreviewDomain: 'previews.kb.test',
    });

    const started = await store1.start(ctx1.projectId, {
      port: 3000,
      name: 'mcp-live',
      ttlMinutes: 30,
    });
    expect(started.status).toBe('active');

    const listed = await store2.list(ctx2.projectId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(started.id);
    expect(listed[0]?.status).toBe('active');

    const storeFile = getPreviewStoreFilePath(cwd);
    expect(statSync(storeFile).mode & 0o777).toBe(0o600);
    const raw = readFileSync(storeFile, 'utf8');
    expect(raw).not.toMatch(/bearer|authorization|secret|token/i);

    const stopped = await store2.stop(ctx2.projectId, started.id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.stoppedAt).toBeDefined();

    const reloaded = await store1.get(ctx1.projectId, started.id);
    expect(reloaded?.status).toBe('stopped');
  });

  // case: S-424.1
  it('executes CLI, REST, and Workflow handlers end-to-end against shared cache state', async () => {
    const cwd = makeTempCwd();
    const cache = new InMemoryCache();
    const ctx = createTestContext({
      pluginId: '@kb-labs/preview',
      pluginVersion: '0.1.0',
      projectId: 'proj-e2e',
      cwd,
      host: 'cli',
      platform: { cache },
    });

    const cliStarted = await startCommand.execute(
      ctx as Parameters<typeof startCommand.execute>[0],
      {
        argv: [],
        flags: {
          port: 4173,
          name: 'Docs Preview',
          ttl: 30,
          host: '127.0.0.1',
          path: '/',
          domain: undefined,
          json: true,
        },
      },
    );
    expect(cliStarted).toMatchObject({
      projectId: 'proj-e2e',
      targetPort: 4173,
      status: 'active',
    });

    const tunnelId = (cliStarted as { id: string }).id;

    const restListed = await listRestHandler.execute(ctx, {});
    expect(restListed.tunnels).toHaveLength(1);
    expect(restListed.tunnels[0]?.id).toBe(tunnelId);

    const restStarted = await startRestHandler.execute(ctx, {
      body: { port: 3001, name: 'REST Preview', ttlMinutes: 45 },
    });
    expect(restStarted.tunnel.status).toBe('active');

    const wfStarted = await startWorkflowHandler.execute(ctx, {
      port: 3002,
      name: 'Workflow Preview',
      ttlMinutes: 20,
    });
    expect(wfStarted.tunnel.status).toBe('active');

    const cliListed = await listCommand.execute(
      ctx as Parameters<typeof listCommand.execute>[0],
      { argv: [], flags: { json: true } },
    );
    expect((cliListed as { tunnels: unknown[] }).tunnels).toHaveLength(3);

    const restStopped = await stopRestHandler.execute(ctx, {
      params: { tunnelId: restStarted.tunnel.id },
    });
    expect(restStopped.tunnel.status).toBe('stopped');

    const wfStopped = await stopWorkflowHandler.execute(ctx, {
      tunnelId: wfStarted.tunnel.id,
    });
    expect(wfStopped.tunnel.status).toBe('stopped');

    const cliStopped = await stopCommand.execute(
      ctx as Parameters<typeof stopCommand.execute>[0],
      { argv: [], flags: { id: tunnelId, json: true } },
    );
    expect((cliStopped as { status: string }).status).toBe('stopped');

    // Studio descriptor uses only @kb-labs/sdk contracts and no internal jargon
    const descriptor = buildPreviewPageDescriptor(manifest);
    expect(descriptor.route).toBe('/p/preview');
    expect(descriptor.routes).toEqual(PREVIEW_ROUTES);
    expect(JSON.stringify(descriptor)).not.toMatch(/\bnodeId\b|\bSpace\b|isCloud/);

    const view = toPreviewTunnelView(restStopped.tunnel);
    expect(view.status).toBe('stopped');
    expect(view.url).toBe(restStopped.tunnel.url);
  });

  // case: S-424.1
  it('forwards start and stop mutations to an optional PreviewGatewayBridge targeting /api/v1/previews', async () => {
    const cache = new InMemoryCache();
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];

    const expiresAtMs = Date.now() + 30 * 60_000;
    const bridge = createHttpPreviewGatewayBridge({
      baseUrl: 'https://gateway.kb.test/',
      hostId: 'host-node-1',
      getHeaders: () => ({ authorization: 'Bearer test-token' }),
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        calls.push({
          url,
          method: init?.method ?? 'GET',
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                tunnel: {
                  tunnelId: 'prev_gw_1',
                  subdomain: 'web-gw1',
                  publicUrl: 'https://web-gw1.preview.kb.test',
                  expiresAt: expiresAtMs,
                },
              },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(null, { status: 204 });
      },
    });

    const store = new PreviewStore(cache, {
      defaultPreviewDomain: 'preview.kb.test',
      gatewayBridge: bridge,
    });

    const created = await store.start('proj-gw', { port: 3000, name: 'web', ttlMinutes: 30 });
    expect(created.id).toBe('prev_gw_1');
    expect(created.subdomain).toBe('web-gw1');
    expect(created.url).toBe('https://web-gw1.preview.kb.test');
    expect(created.expiresAt).toBe(new Date(expiresAtMs).toISOString());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://gateway.kb.test/api/v1/previews');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toMatchObject({
      projectId: 'proj-gw',
      targetPort: 3000,
      ttlMs: 30 * 60_000,
      hostId: 'host-node-1',
    });
    expect((calls[0]?.body as { subdomain?: string }).subdomain).toMatch(/^web-/);

    await expect(bridge.createTunnel({
      projectId: 'proj-gw',
      tunnel: { ...created, targetPort: 5050 },
    })).rejects.toBeInstanceOf(PreviewValidationError);
    expect(calls).toHaveLength(1);

    const stopped = await store.stop('proj-gw', created.id);
    expect(stopped.status).toBe('stopped');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe('https://gateway.kb.test/api/v1/previews/prev_gw_1');
    expect(calls[1]?.method).toBe('DELETE');
  });

  // case: S-424.1
  it('fails closed in secured/distributed mode when gatewayBridge or studioDomain is missing and enforces expanded PSL', async () => {
    const originalEnv = { ...process.env };
    try {
      // Expanded compound public suffixes reject sibling registrable domains
      for (const suffix of ['gov.uk', 'com.au', 'workers.dev', 'cloudfront.net', 'herokuapp.com']) {
        expect(() =>
          validateStartPreviewInput({
            port: 3000,
            previewDomain: `pv.shared.${suffix}`,
            studioDomain: `studio.shared.${suffix}`,
          }),
        ).toThrowError(PreviewValidationError);
      }

      // requireStudioDomain refuses missing/blank studioDomain
      try {
        validateStartPreviewInput({ port: 3000, requireStudioDomain: true });
        expect.unreachable('Expected missing studioDomain to be rejected');
      } catch (error) {
        expect(error).toBeInstanceOf(PreviewValidationError);
        expect((error as PreviewValidationError).code).toBe('KB_HOST_EXPOSURE_REFUSED');
      }

      const cache = new InMemoryCache();
      const missingBridgeStore = new PreviewStore(cache, {
        defaultPreviewDomain: 'previews.kb.test',
        studioDomain: 'studio.example.com',
        requireGatewayPublication: true,
      });
      await expect(missingBridgeStore.start('proj-sec', { port: 3000 })).rejects.toMatchObject({
        code: 'KB_HOST_EXPOSURE_REFUSED',
      });
      expect(await missingBridgeStore.list('proj-sec')).toEqual([]);

      const missingDomainStore = new PreviewStore(cache, {
        defaultPreviewDomain: 'previews.kb.test',
        requireGatewayPublication: true,
        gatewayBridge: {
          createTunnel: async () => undefined,
          stopTunnel: async () => undefined,
        },
      });
      await expect(missingDomainStore.start('proj-sec', { port: 3000 })).rejects.toMatchObject({
        code: 'KB_HOST_EXPOSURE_REFUSED',
      });
      expect(await missingDomainStore.list('proj-sec')).toEqual([]);

      // createProjectPreviewStore reads KB_SECURED_MODE and falls back to KB_GATEWAY_URL when KB_PREVIEW_DOMAIN is set
      delete process.env.KB_PREVIEW_GATEWAY_URL;
      delete process.env.KB_GATEWAY_URL;
      delete process.env.KB_PREVIEW_DOMAIN;
      delete process.env.KB_STUDIO_DOMAIN;
      process.env.KB_SECURED_MODE = 'true';

      const ctx = createTestContext({
        pluginId: '@kb-labs/preview',
        pluginVersion: '0.1.0',
        projectId: 'proj-sec-env',
        cwd: makeTempCwd(),
        host: 'rest',
        platform: { cache: new InMemoryCache() },
      });
      const securedStore = createProjectPreviewStore(ctx);
      await expect(securedStore.start('proj-sec-env', { port: 3000 })).rejects.toMatchObject({
        code: 'KB_HOST_EXPOSURE_REFUSED',
      });
      expect(await securedStore.list('proj-sec-env')).toEqual([]);

      process.env.KB_DISTRIBUTED_EXECUTION = 'true';
      process.env.KB_GATEWAY_URL = 'https://gw.kb.test';
      process.env.KB_PREVIEW_DOMAIN = 'previews.kb.test';
      process.env.KB_STUDIO_DOMAIN = 'studio.example.com';
      const origFetch = globalThis.fetch;
      let calledUrl = '';
      globalThis.fetch = async (input) => {
        calledUrl = typeof input === 'string' ? input : input.toString();
        return new Response(
          JSON.stringify({ ok: true, data: { tunnel: { id: 'prev_env_1', url: 'https://app.previews.kb.test' } } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      };
      try {
        const bridgedStore = createProjectPreviewStore(ctx);
        const created = await bridgedStore.start('proj-sec-env', { port: 3000, name: 'app' });
        expect(calledUrl).toBe('https://gw.kb.test/api/v1/previews');
        expect(created.id).toBe('prev_env_1');
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      process.env = originalEnv;
    }
  });

  // case: S-424.1
  it('fails closed from trusted ctx.runtimeMode/executionHostType/hostContext.securedMode even with empty process.env', async () => {
    const originalEnv = { ...process.env };
    try {
      delete process.env.KB_SECURED_MODE;
      delete process.env.KB_DISTRIBUTED_EXECUTION;
      delete process.env.KB_PREVIEW_GATEWAY_URL;
      delete process.env.KB_GATEWAY_URL;
      delete process.env.KB_PREVIEW_DOMAIN;
      delete process.env.KB_STUDIO_DOMAIN;

      const cases = [
        { runtimeMode: 'secured' as const, executionHostType: 'local' as const },
        { runtimeMode: 'local' as const, executionHostType: 'cloud' as const },
        { hostContext: { host: 'rest' as const, securedMode: true } },
        { hostContext: { host: 'ws' as const, securedMode: true } },
      ];

      for (const overrides of cases) {
        const baseCtx = createTestContext({
          pluginId: '@kb-labs/preview',
          pluginVersion: '0.1.0',
          projectId: 'proj-ctx-sec',
          cwd: makeTempCwd(),
          host: 'rest',
          platform: { cache: new InMemoryCache() },
        });
        const store = createProjectPreviewStore({
          ...baseCtx,
          ...overrides,
        });
        await expect(store.start('proj-ctx-sec', { port: 3000 })).rejects.toMatchObject({
          code: 'KB_HOST_EXPOSURE_REFUSED',
        });
        expect(await store.list('proj-ctx-sec')).toEqual([]);
      }
    } finally {
      process.env = originalEnv;
    }
  });
});
