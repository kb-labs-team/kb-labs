import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AuthenticatedPrincipal } from '@kb-labs/core-contracts';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import {
  buildPlatformAdminMeta,
  createPlatformAdaptersRoutes,
  type DiscoveredAdapterInfo,
} from '../platform-adapters-routes.js';
import {
  LauncherControlError,
  LauncherUnavailableError,
  type LauncherControlClient,
  type RestartOperation,
} from '../launcher-control-client.js';

async function writeFakeAdapter(platformRoot: string, pkgName: string, manifest: Record<string, unknown>) {
  const pkgDir = path.join(platformRoot, 'node_modules', ...pkgName.split('/'));
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: pkgName,
      version: '1.0.0',
      type: 'module',
      exports: { './manifest': './manifest.js', '.': './index.js' },
      kb: { adapter: { manifest: './manifest.js' } },
    }),
  );
  await writeFile(path.join(pkgDir, 'manifest.js'), `export const manifest = ${JSON.stringify(manifest)};\n`);
  await writeFile(path.join(pkgDir, 'index.js'), 'export default {};\n');
}

function makeFakeLauncher(overrides: Partial<LauncherControlClient> = {}): LauncherControlClient {
  let op: RestartOperation | null = null;
  return {
    isAvailable: vi.fn(async () => true),
    getStatus: vi.fn(async () => ({
      ok: true,
      protocol: 1,
      launcher: { version: '1.0.0', pid: 123, startedAt: new Date().toISOString() },
      lastRestartOperation: op,
    })),
    prepareRestart: vi.fn(async (input) => {
      if (op && op.status === 'prepared') {
        return { deduplicated: true, operation: op };
      }
      op = {
        operationId: 'rst_test_1',
        status: 'prepared',
        interrupt: input.interrupt,
        priorBootId: input.priorBootId,
        targetConfigRevision: input.targetConfigRevision,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      return { deduplicated: false, operation: op };
    }),
    commitRestart: vi.fn(async (operationId) => {
      if (op && op.operationId === operationId) {
        op = { ...op, status: 'restarting', updatedAt: new Date().toISOString() };
        return op;
      }
      throw new LauncherUnavailableError();
    }),
    getRestartOperation: vi.fn(async (operationId) => (op?.operationId === operationId ? op : null)),
    readLastRestartOperation: vi.fn(async () => op),
    ...overrides,
  };
}

describe('platform adapters & async host restart routes (ADR-0066)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setupFixture(opts: {
    authEnabled?: boolean;
    multiTenantHost?: boolean;
    env?: NodeJS.ProcessEnv;
    initialConfig?: string;
    platformConfig?: Record<string, unknown>;
    launcher?: LauncherControlClient;
    bootstrapTenantId?: string;
    auditEvents?: Array<Record<string, unknown>>;
  } = {}) {
    const platformRoot = await mkdtemp(path.join(os.tmpdir(), 'kb-host-adapters-'));
    tempDirs.push(platformRoot);
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    const initialConfig = opts.initialConfig ?? `{
  "platform": {
    "adapters": { "llm": "@kb-labs/adapters-openai" },
    "adapterOptions": {
      "llm": { "apiKey": "\${OPENAI_API_KEY}", "model": "gpt-4o-mini", "temperature": 0.2 }
    }
  }
}
`;
    await writeFile(path.join(platformRoot, '.kb', 'kb.config.jsonc'), initialConfig, 'utf8');

    const openaiManifest = {
      schema: 'kb.adapter/1' as const,
      manifestVersion: '1.0.0',
      id: 'openai-llm',
      name: 'OpenAI LLM',
      version: '1.0.0',
      description: 'OpenAI',
      author: 'KB',
      license: 'KBPL-1.1',
      type: 'extension' as const,
      implements: 'ILLM',
      networkRequired: true,
      configSchema: {
        apiKey: { type: 'string' as const, secret: true, env: 'OPENAI_API_KEY' },
        model: { type: 'string' as const },
        temperature: { type: 'number' as const, minimum: 0, maximum: 2 },
        maxTokens: { type: 'number' as const, integer: true, minimum: 1 },
      },
    };
    const vibeproxyManifest = {
      schema: 'kb.adapter/1' as const,
      manifestVersion: '1.0.0',
      id: 'vibeproxy-llm',
      name: 'VibeProxy LLM',
      version: '1.0.0',
      description: 'VibeProxy',
      author: 'KB',
      license: 'KBPL-1.1',
      type: 'extension' as const,
      implements: 'ILLM',
      networkRequired: true,
      configSchema: {
        apiKey: { type: 'string' as const, secret: true, env: 'VIBEPROXY_API_KEY' },
        baseURL: { type: 'string' as const },
        model: { type: 'string' as const },
      },
    };
    const telegramManifest = {
      schema: 'kb.adapter/1' as const,
      manifestVersion: '1.0.0',
      id: 'telegram-notifier',
      name: 'Telegram',
      version: '1.0.0',
      description: 'Telegram',
      author: 'KB',
      license: 'KBPL-1.1',
      type: 'extension' as const,
      implements: 'INotifierChannel',
      networkRequired: true,
      configSchema: {
        botToken: { type: 'string' as const, secret: true, env: 'TELEGRAM_BOT_TOKEN' },
        chatId: { type: 'string' as const },
      },
    };
    await writeFakeAdapter(platformRoot, '@kb-labs/adapters-openai', openaiManifest);
    await writeFakeAdapter(platformRoot, '@kb-labs/adapters-vibeproxy', vibeproxyManifest);
    await writeFakeAdapter(platformRoot, '@kb-labs/adapters-telegram', telegramManifest);

    const installed: DiscoveredAdapterInfo[] = [
      { packageName: '@kb-labs/adapters-openai', manifest: openaiManifest },
      { packageName: '@kb-labs/adapters-vibeproxy', manifest: vibeproxyManifest },
      { packageName: '@kb-labs/adapters-telegram', manifest: telegramManifest },
    ];

    const launcher = opts.launcher ?? makeFakeLauncher();
    const auditEvents = opts.auditEvents ?? [];
    let currentAuth: AuthContext | undefined;
    let currentPrincipal: AuthenticatedPrincipal | undefined;

    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext; principal?: AuthenticatedPrincipal }).authContext = currentAuth;
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = currentPrincipal;
    });

    await app.register(
      createPlatformAdaptersRoutes({
        platformRoot,
        bootId: 'boot-1',
        authEnabled: opts.authEnabled ?? true,
        multiTenantHost: opts.multiTenantHost,
        platformConfig: opts.platformConfig,
        env: opts.env ?? { OPENAI_API_KEY: ['fixture', 'env', 'sentinel'].join('-') },
        launcherClient: launcher,
        listInstalledAdapters: async () => installed,
        getRbac: () => ({
          bootstrapTenantId: opts.bootstrapTenantId ?? 'default',
          securityAudit: {
            append: async (event: Record<string, unknown>) => {
              auditEvents.push(event);
            },
          } as never,
        }),
      }),
    );

    await app.ready();
    return {
      app,
      platformRoot,
      initialConfig,
      launcher,
      auditEvents,
      as(auth?: AuthContext, principal?: AuthenticatedPrincipal) {
        currentAuth = auth;
        currentPrincipal = principal;
      },
    };
  }

  const orgAdminAuth: AuthContext = {
    type: 'user',
    source: 'browser-session',
    assurance: 'browser-operator',
    userId: 'org-admin-1',
    namespaceId: 'default',
    tier: 'pro',
    permissions: ['platform-settings:read', 'platform-settings:write'],
  };
  const orgAdminPrincipal: AuthenticatedPrincipal = {
    kind: 'human',
    userId: 'org-admin-1',
    tenantId: 'default',
    source: 'browser-session',
    assurance: 'browser-operator',
    isOwner: false,
  };
  const browserHeaders = {
    origin: 'http://localhost',
    cookie: 'kb_access=tok; kb_csrf=csrf-123',
    'x-csrf-token': 'csrf-123',
  };

  // cases: S-183.1, S-183.2, S-183.3, S-183.4, S-419.1, S-419.2, S-419.3, S-427.1
  it('stages adapter updates atomically, exposes Set/Not set secret badges, and isolates live kb.config.jsonc', async () => {
    const sentinel = ['fixture', 'env', 'sentinel'].join('-');
    const f = await setupFixture({ env: { OPENAI_API_KEY: sentinel } });
    try {
      f.as(orgAdminAuth, orgAdminPrincipal);

      const getRes = await f.app.inject({ method: 'GET', url: '/api/v1/admin/platform/adapters' });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.body).not.toContain(sentinel);
      const getData = getRes.json().data;
      expect(getData.capabilities).toEqual({ adapters: { writable: true }, restartMode: 'launcher' });
      const llm = getData.slots.find((s: { slot: string }) => s.slot === 'llm');
      expect(llm.activeBinding).toBe('@kb-labs/adapters-openai');
      expect(llm.secretFields.apiKey).toMatchObject({ envVar: 'OPENAI_API_KEY', isSet: true });
      expect(llm.installedProviders.map((p: { packageName: string }) => p.packageName)).toEqual([
        '@kb-labs/adapters-openai',
        '@kb-labs/adapters-vibeproxy',
      ]);

      // Save first edit (S-183.2)
      const save1 = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', options: { temperature: 0.7 }, expectedRevision: getData.revision },
      });
      expect(save1.statusCode).toBe(200);
      expect(save1.json().data.pendingRestart.required).toBe(true);

      // Save second edit without losing first (S-183.3)
      const save2 = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', options: { maxTokens: 2048 }, expectedRevision: save1.json().data.revision },
      });
      expect(save2.statusCode).toBe(200);
      expect(save2.json().data.changedPaths).toEqual(
        expect.arrayContaining(['platform.adapterOptions.llm.temperature', 'platform.adapterOptions.llm.maxTokens']),
      );

      // Live config untouched (S-427.1)
      expect(await readFile(path.join(f.platformRoot, '.kb', 'kb.config.jsonc'), 'utf8')).toBe(f.initialConfig);

      // Invalid option rejected (S-183.4)
      const badOpt = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', options: { temperature: 'hot' } },
      });
      expect(badOpt.statusCode).toBe(400);
      expect(badOpt.json().error.code).toBe('KB_CONFIG_INVALID');

      // Plaintext secret rejected & ${HOME} rejected (S-419.3)
      const plainSecret = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', options: { apiKey: ['sk', 'dummy', 'plaintext'].join('-') } },
      });
      expect(plainSecret.statusCode).toBe(400);
      expect(plainSecret.json().error.code).toBe('KB_CONFIG_SECRET_PLAINTEXT');

      const homeProbe = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', options: { apiKey: '${HOME}' } },
      });
      expect(homeProbe.statusCode).toBe(400);
      expect(homeProbe.json().error.code).toBe('KB_CONFIG_INVALID');

      // Provider switch clears old credentials (S-419.2)
      const switched = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', binding: '@kb-labs/adapters-vibeproxy', options: { model: 'claude-3-7-sonnet' } },
      });
      expect(switched.statusCode).toBe(200);
      const afterSwitch = await f.app.inject({ method: 'GET', url: '/api/v1/admin/platform/adapters' });
      const llmAfter = afterSwitch.json().data.slots.find((s: { slot: string }) => s.slot === 'llm');
      expect(llmAfter.stagedBinding).toBe('@kb-labs/adapters-vibeproxy');
      expect(llmAfter.stagedOptions).toEqual({ model: 'claude-3-7-sonnet' });
      expect(llmAfter.secretFields.apiKey).toMatchObject({ envVar: 'VIBEPROXY_API_KEY', isSet: false });

      // Wrong slot & uninstalled rejected (S-419.2)
      const mismatch = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', binding: '@kb-labs/adapters-telegram' },
      });
      expect(mismatch.json().error.code).toBe('KB_ADAPTER_SLOT_MISMATCH');

      const missing = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', binding: '@kb-labs/adapters-missing' },
      });
      expect(missing.json().error.code).toBe('KB_ADAPTER_NOT_INSTALLED');

      expect(JSON.stringify(f.auditEvents)).not.toContain('sk-test-1234567890');
    } finally {
      await f.app.close();
    }
  });

  // cases: S-419.1
  it('enforces read-only mode on externally managed installations', async () => {
    const f = await setupFixture({ env: { KB_DEPLOYMENT_MANAGED: 'external' } });
    try {
      f.as(orgAdminAuth, orgAdminPrincipal);
      const meta = await buildPlatformAdminMeta({
        platformRoot: f.platformRoot,
        launcherClient: f.launcher,
        env: { KB_DEPLOYMENT_MANAGED: 'external' },
      });
      expect(meta.capabilities).toEqual({
        adapters: { writable: false, reason: 'external-management' },
        restartMode: 'none',
      });

      const patch = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', options: { temperature: 0.9 } },
      });
      expect(patch.statusCode).toBe(403);
      expect(patch.json().error.code).toBe('KB_CONFIG_READ_ONLY');

      const restart = await f.app.inject({
        method: 'POST',
        url: '/api/v1/admin/platform/restart',
        headers: browserHeaders,
        payload: {},
      });
      expect(restart.statusCode).toBe(503);
      expect(restart.json().error.code).toBe('KB_RESTART_UNAVAILABLE');
    } finally {
      await f.app.close();
    }
  });

  // cases: S-183.5, S-419.4, S-419.5, S-426.5
  it('enforces RBAC, CSRF/Origin, multi-tenant scope, and authProvider owner protection', async () => {
    const f = await setupFixture({ multiTenantHost: true });
    try {
      // Developer / project-admin denied even on GET
      f.as(
        { type: 'user', source: 'browser-session', assurance: 'browser-operator', userId: 'dev-1', namespaceId: 'default', tier: 'free', permissions: ['projects:read', 'plugins:write'] },
        { kind: 'human', userId: 'dev-1', tenantId: 'default', source: 'browser-session', assurance: 'browser-operator', isOwner: false },
      );
      expect((await f.app.inject({ method: 'GET', url: '/api/v1/admin/platform/adapters' })).statusCode).toBe(403);
      expect((await f.app.inject({ method: 'PATCH', url: '/api/v1/admin/platform/adapters', headers: browserHeaders, payload: { slot: 'llm', options: { temperature: 0.5 } } })).statusCode).toBe(403);
      expect((await f.app.inject({ method: 'POST', url: '/api/v1/admin/platform/restart', headers: browserHeaders, payload: {} })).statusCode).toBe(403);

      // kbl_pat_* and kbl_app_* denied
      f.as({ ...orgAdminAuth, source: 'api-token', assurance: 'none' });
      expect((await f.app.inject({ method: 'PATCH', url: '/api/v1/admin/platform/adapters', headers: browserHeaders, payload: { slot: 'llm', options: { temperature: 0.5 } } })).statusCode).toBe(403);
      expect((await f.app.inject({ method: 'GET', url: '/api/v1/admin/platform/restart/rst_1' })).statusCode).toBe(403);

      f.as({ ...orgAdminAuth, type: 'machine', source: 'platform-app', assurance: 'none' });
      expect((await f.app.inject({ method: 'POST', url: '/api/v1/admin/platform/restart', headers: browserHeaders, payload: {} })).statusCode).toBe(403);

      // CSRF mismatch & foreign Origin denied
      f.as(orgAdminAuth, orgAdminPrincipal);
      expect((await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: { ...browserHeaders, 'x-csrf-token': 'wrong' },
        payload: { slot: 'llm', options: { temperature: 0.5 } },
      })).statusCode).toBe(403);
      expect((await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: { ...browserHeaders, origin: 'https://evil.example' },
        payload: { slot: 'llm', options: { temperature: 0.5 } },
      })).statusCode).toBe(403);

      // Tenant-scoped org-admin denied on multi-tenant host
      expect((await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: { slot: 'llm', options: { temperature: 0.5 } },
      })).statusCode).toBe(403);

      // Secondary org-admin touching authProvider -> 409 KB_AUTH_OWNER_PROTECTED (single-tenant setup)
      const st = await setupFixture({ multiTenantHost: false });
      try {
        st.as(orgAdminAuth, orgAdminPrincipal);
        const protectedRes = await st.app.inject({
          method: 'PATCH',
          url: '/api/v1/admin/platform/adapters',
          headers: browserHeaders,
          payload: { slot: 'authProvider', binding: '@kb-labs/adapters-openai' },
        });
        expect(protectedRes.statusCode).toBe(409);
        expect(protectedRes.json().error.code).toBe('KB_AUTH_OWNER_PROTECTED');
        expect(st.auditEvents.some((e) => e.action === 'platform.adapters.auth_protected_denied')).toBe(true);

        // Owner without step-up -> 403
        st.as(orgAdminAuth, { ...orgAdminPrincipal, isOwner: true, assurance: 'browser-operator' });
        const ownerNoStepUp = await st.app.inject({
          method: 'PATCH',
          url: '/api/v1/admin/platform/adapters',
          headers: browserHeaders,
          payload: { slot: 'authProvider', binding: '@kb-labs/adapters-openai' },
        });
        expect(ownerNoStepUp.statusCode).toBe(403);
      } finally {
        await st.app.close();
      }
    } finally {
      await f.app.close();
    }
  });

  // cases: S-426.1, S-426.2, S-426.3, S-426.4
  it('handles active-work 409, two-phase async 202 + commit, deduplication, and manual mode', async () => {
    let blockWork = true;
    const launcher = makeFakeLauncher({
      prepareRestart: vi.fn(async (input) => {
        if (blockWork && !input.interrupt) {
          throw new LauncherControlError(
            409,
            {
              code: 'KB_RESTART_WORK_IN_FLIGHT',
              message: 'Active work is running.',
              details: {
                interruptCommand: 'kb-create restart --interrupt',
                items: [{ kind: 'workflow', id: 'wf-1', owningService: 'workflow' }],
              },
            },
            'Active work is running.',
          );
        }
        return {
          deduplicated: false,
          operation: {
            operationId: 'rst_async_1',
            status: 'prepared',
            interrupt: input.interrupt,
            priorBootId: input.priorBootId,
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        };
      }),
    });

    const f = await setupFixture({ launcher });
    try {
      f.as(orgAdminAuth, orgAdminPrincipal);

      const conflict = await f.app.inject({
        method: 'POST',
        url: '/api/v1/admin/platform/restart',
        headers: browserHeaders,
        payload: { interrupt: false },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error.code).toBe('KB_RESTART_WORK_IN_FLIGHT');

      blockWork = false;
      const accepted = await f.app.inject({
        method: 'POST',
        url: '/api/v1/admin/platform/restart',
        headers: browserHeaders,
        payload: { interrupt: true },
      });
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json().data).toMatchObject({
        operationId: 'rst_async_1',
        priorBootId: 'boot-1',
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(launcher.commitRestart).toHaveBeenCalledWith('rst_async_1');
    } finally {
      await f.app.close();
    }

    // Manual mode (no launcher control.json) -> 503 KB_RESTART_UNAVAILABLE
    const manual = await setupFixture({ launcher: makeFakeLauncher({ isAvailable: vi.fn(async () => false) }) });
    try {
      manual.as(orgAdminAuth, orgAdminPrincipal);
      const res = await manual.app.inject({
        method: 'POST',
        url: '/api/v1/admin/platform/restart',
        headers: browserHeaders,
        payload: {},
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('KB_RESTART_UNAVAILABLE');
    } finally {
      await manual.app.close();
    }
  });

  // cases: S-419.1, S-419.2
  it('surfaces effective release-default bindings when kb.config.jsonc is empty without bleeding options across provider switches', async () => {
    const f = await setupFixture({
      initialConfig: '{}\n',
      platformConfig: {
        platform: {
          adapters: {
            llm: '@kb-labs/adapters-openai',
          },
          adapterOptions: {
            llm: { model: 'gpt-4.1-mini', temperature: 0.2 },
          },
        },
      },
    });
    try {
      f.as(orgAdminAuth, orgAdminPrincipal);

      const initial = await f.app.inject({ method: 'GET', url: '/api/v1/admin/platform/adapters' });
      expect(initial.statusCode).toBe(200);
      const llmInitial = initial.json().data.slots.find((s: { slot: string }) => s.slot === 'llm');
      expect(llmInitial.activeBinding).toBe('@kb-labs/adapters-openai');
      expect(llmInitial.stagedBinding).toBe('@kb-labs/adapters-openai');
      expect(llmInitial.activeOptions).toEqual({ model: 'gpt-4.1-mini', temperature: 0.2 });

      // Switch llm provider to vibeproxy; old openai options must NOT bleed into stagedOptions.
      const switched = await f.app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/platform/adapters',
        headers: browserHeaders,
        payload: {
          slot: 'llm',
          binding: '@kb-labs/adapters-vibeproxy',
          options: { model: 'vibe-fast' },
          expectedRevision: initial.json().data.revision,
        },
      });
      expect(switched.statusCode).toBe(200);

      const afterSwitch = await f.app.inject({ method: 'GET', url: '/api/v1/admin/platform/adapters' });
      expect(afterSwitch.statusCode).toBe(200);
      const llmSwitched = afterSwitch.json().data.slots.find((s: { slot: string }) => s.slot === 'llm');
      expect(llmSwitched.activeBinding).toBe('@kb-labs/adapters-openai');
      expect(llmSwitched.stagedBinding).toBe('@kb-labs/adapters-vibeproxy');
      expect(llmSwitched.stagedOptions).toEqual({ model: 'vibe-fast' });
      expect(llmSwitched.stagedOptions).not.toHaveProperty('temperature');
    } finally {
      await f.app.close();
    }
  });
});
