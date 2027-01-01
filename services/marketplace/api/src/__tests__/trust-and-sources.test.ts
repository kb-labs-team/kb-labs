import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { computePermissionsFingerprint, createContextLogger } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { MarketplaceService } from '@kb-labs/marketplace-core';
import { createServer } from '../server.js';

const SECRET = 'wave2-test-secret';

function signedHeaders(permissions: string[], userId = 'u-test'): Record<string, string> {
  return forwardedIdentityHeaders(
    {
      type: 'user',
      userId,
      namespaceId: 'local',
      tier: 'pro',
      permissions,
    },
    SECRET,
  );
}

describe('Marketplace trust, sources, and PermissionDiffGate API', () => {
  let root: string;
  let prevSecret: string | undefined;
  let prevSecuredMode: string | undefined;
  let prevTopology: string | undefined;

  beforeEach(() => {
    prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    prevSecuredMode = process.env.KB_SECURED_MODE;
    prevTopology = process.env.KB_TOPOLOGY;
    process.env.GATEWAY_INTERNAL_SECRET = SECRET;
    delete process.env.KB_SECURED_MODE;
    delete process.env.KB_TOPOLOGY;
    root = mkdtempSync(path.join(tmpdir(), 'kb-mkt-trust-api-'));
  });

  afterEach(() => {
    if (prevSecret === undefined) {
      delete process.env.GATEWAY_INTERNAL_SECRET;
    } else {
      process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
    }
    if (prevSecuredMode === undefined) {
      delete process.env.KB_SECURED_MODE;
    } else {
      process.env.KB_SECURED_MODE = prevSecuredMode;
    }
    if (prevTopology === undefined) {
      delete process.env.KB_TOPOLOGY;
    } else {
      process.env.KB_TOPOLOGY = prevTopology;
    }
    rmSync(root, { recursive: true, force: true });
  });

  async function buildApp(
    reloadSources?: () => Promise<{ sources: never[] }>,
    resolveProjectRoot?: (projectId: string) => Promise<string | undefined>,
  ) {
    const baseLogger = new NoOpLogger();
    const logger = createContextLogger(baseLogger, {
      applicationId: 'marketplace-api-test',
      serviceId: 'marketplace',
      instanceId: 'test',
      layer: 'service',
    });
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [],
      logger: baseLogger,
      allowLocalPaths: true,
      resolveSelectedAdapterSlot: async () => null,
      ...(reloadSources ? { reloadSources } : {}),
    });
    return createServer({
      service,
      logger,
      ...(resolveProjectRoot ? { resolveProjectRoot } : {}),
    });
  }

  // case: S-433.4
  it('enforces marketplace:trust for grant/revoke and stores grants outside marketplace.lock', async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'kb-mkt-proj-grant-'));
    const app = await buildApp(undefined, async (pid) => (pid === 'proj-a' ? projectDir : undefined));
    try {
      const denied = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE, PERMISSIONS.MARKETPLACE_READ]),
        payload: {
          id: 'local-tool',
          kind: 'plugin',
          scope: 'project',
          projectId: 'proj-a',
          projectRoot: projectDir,
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'a'.repeat(64),
          source: 'local',
        },
      });
      expect(denied.statusCode).toBe(403);

      const granted = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: 'local-tool',
          kind: 'plugin',
          scope: 'project',
          projectId: 'proj-a',
          projectRoot: projectDir,
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'a'.repeat(64),
          source: 'local',
          permissions: { fs: { read: ['**/*'] } },
        },
      });
      expect(granted.statusCode).toBe(200);
      expect(granted.json().data.grant.id).toBe('local-tool');

      const listed = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/trust',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().data.grants).toHaveLength(1);

      const revoked = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/revoke',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: { id: 'local-tool', scope: 'project', projectId: 'proj-a' },
      });
      expect(revoked.statusCode).toBe(200);
      expect(revoked.json().data.revoked).toBe(true);
      expect(revoked.json().data.requiresReload).toBe(true);
    } finally {
      await app.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // case: S-434.1
  it('manages named multi-registry sources with redacted authToken and triggers hot-reload', async () => {
    let reloadCalls = 0;
    const app = await buildApp(async () => {
      reloadCalls += 1;
      return { sources: [] };
    });
    try {
      const baseAdded = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'official',
          tier: 'official',
          url: 'https://official.example',
          signingPublicKey: 'ed25519:official-key',
        },
      });
      expect(baseAdded.statusCode).toBe(200);

      const added = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'acme',
          tier: 'corporate',
          url: 'https://registry.acme.example',
          signingPublicKey: 'ed25519:acme-key',
          authToken: 'secret-token-value',
        },
      });
      expect(added.statusCode).toBe(200);
      expect(reloadCalls).toBe(2);
      const body = added.json();
      expect(body.data.source.name).toBe('acme');
      expect(body.data.source.hasAuthToken).toBe(true);
      expect(JSON.stringify(body)).not.toContain('secret-token-value');

      const listed = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().data.sources).toHaveLength(2);

      const removed = await app.inject({
        method: 'DELETE',
        url: '/api/v1/marketplace/sources/acme',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().data.sources).toHaveLength(1);
      expect(reloadCalls).toBe(3);

      // Refuses removing the last remaining source
      const lastDelete = await app.inject({
        method: 'DELETE',
        url: '/api/v1/marketplace/sources/official',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      });
      expect(lastDelete.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  // case: S-434.1
  it('rejects env interpolation or http authToken, local.jsonc conflicts, and rolls back failed reloads', async () => {
    let failReload = false;
    const app = await buildApp(async () => {
      if (failReload) { throw new Error('boom'); }
      return { sources: [] };
    });
    try {
      const envToken = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'bad-env',
          url: 'https://corp.example',
          signingPublicKey: 'k-corp',
          authToken: '${SECRET_TOKEN}',
        },
      });
      expect(envToken.statusCode).toBe(400);

      const httpToken = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'bad-http',
          url: 'http://corp.example',
          signingPublicKey: 'k-corp',
          authToken: 'plain-token',
        },
      });
      expect(httpToken.statusCode).toBe(400);

      failReload = true;
      const rolledBack = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'rollback-me',
          url: 'https://corp.example',
          signingPublicKey: 'k-corp',
        },
      });
      expect(rolledBack.statusCode).toBe(409);
      const afterRollback = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(afterRollback.json().data.sources).toHaveLength(0);
      failReload = false;

      const kbDir = path.join(root, '.kb');
      mkdirSync(kbDir, { recursive: true });
      writeFileSync(
        path.join(kbDir, 'kb.config.local.jsonc'),
        '{ "marketplace": { "sources": [] } }\n',
      );
      const conflict = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'blocked-by-local-jsonc',
          url: 'https://corp.example',
          signingPublicKey: 'k-corp',
        },
      });
      expect(conflict.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });

  // case: S-431.3
  it('blocks project-bound callers from mutating project scope without explicit projectId', async () => {
    const app = await buildApp();
    try {
      const scopedHeaders = forwardedIdentityHeaders(
        {
          type: 'user',
          userId: 'u-proj',
          namespaceId: 'local',
          tier: 'pro',
          permissions: [PERMISSIONS.PLUGINS_WRITE],
          patAllowedProjectIds: ['proj-allowed'],
        },
        SECRET,
      );
      const denied = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/link',
        headers: scopedHeaders,
        payload: {
          scope: 'project',
          projectRoot: root,
          path: root,
        },
      });
      expect(denied.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  // case: S-434.1
  it('reads winning jsonc layer and writes overrides to .kb/kb.config.local.json without touching jsonc comments', async () => {
    const kbDir = path.join(root, '.kb');
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(
      path.join(kbDir, 'kb.config.json'),
      JSON.stringify({
        marketplace: {
          sources: [{ kind: 'registry', name: 'shadowed', url: 'https://shadowed.example', signingPublicKey: 'k-shadow' }],
        },
      }),
    );
    const jsoncContent = `// platform config\n{\n  "marketplace": {\n    "sources": [\n      { "kind": "registry", "name": "official", "tier": "official", "url": "https://official.example", "signingPublicKey": "k-official" }\n    ]\n  }\n}\n`;
    const jsoncPath = path.join(kbDir, 'kb.config.jsonc');
    writeFileSync(jsoncPath, jsoncContent);

    const app = await buildApp();
    try {
      const initial = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(initial.statusCode).toBe(200);
      expect(initial.json().data.sources.map((s: { name: string }) => s.name)).toEqual(['official']);

      const added = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'corp',
          tier: 'corporate',
          url: 'https://corp.example',
          signingPublicKey: 'k-corp',
        },
      });
      expect(added.statusCode).toBe(200);
      expect(added.json().data.sources.map((s: { name: string }) => s.name)).toEqual(['official', 'corp']);

      const localPath = path.join(kbDir, 'kb.config.local.json');
      expect(existsSync(localPath)).toBe(true);
      expect(statSync(localPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(jsoncPath, 'utf8')).toBe(jsoncContent);

      const afterAdd = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(afterAdd.json().data.sources.map((s: { name: string }) => s.name)).toEqual(['official', 'corp']);

      const removed = await app.inject({
        method: 'DELETE',
        url: '/api/v1/marketplace/sources/corp',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().data.sources.map((s: { name: string }) => s.name)).toEqual(['official']);
    } finally {
      await app.close();
    }
  });

  // case: S-434.1
  it('reads .kb/generated/platform.json and shared state/kb.config.json* layers and writes API overrides to .kb/kb.config.local.json', async () => {
    const installRoot = mkdtempSync(path.join(tmpdir(), 'kb-mkt-v2-layout-'));
    const versionRoot = path.join(installRoot, 'versions', '2.124.0');
    const generatedDir = path.join(versionRoot, '.kb', 'generated');
    const sharedStateDir = path.join(installRoot, 'state');
    mkdirSync(generatedDir, { recursive: true });
    mkdirSync(sharedStateDir, { recursive: true });

    const generatedContent = JSON.stringify({
      marketplace: {
        sources: [
          { kind: 'registry', name: 'official', tier: 'official', url: 'https://official.example', signingPublicKey: 'k-official' },
          { kind: 'npm', url: 'https://registry.npmjs.org' },
        ],
      },
    });
    const generatedPath = path.join(generatedDir, 'platform.json');
    writeFileSync(generatedPath, generatedContent);

    const baseLogger = new NoOpLogger();
    const logger = createContextLogger(baseLogger, {
      applicationId: 'marketplace-api-test',
      serviceId: 'marketplace',
      instanceId: 'test',
      layer: 'service',
    });
    const service = new MarketplaceService({
      platformRoot: versionRoot,
      sources: [],
      logger: baseLogger,
      allowLocalPaths: true,
      resolveSelectedAdapterSlot: async () => null,
    });
    const app = await createServer({ service, logger });
    try {
      const fromGenerated = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(fromGenerated.statusCode).toBe(200);
      expect(fromGenerated.json().data.sources.map((s: { kind: string; name: string }) => `${s.kind}:${s.name}`)).toEqual([
        'registry:official',
        'npm:npm',
      ]);

      const stateConfigPath = path.join(sharedStateDir, 'kb.config.jsonc');
      const stateContent = `// shared platform state\n{\n  "marketplace": {\n    "sources": [\n      { "kind": "registry", "name": "official", "tier": "official", "url": "https://official.example", "signingPublicKey": "k-official" },\n      { "kind": "registry", "name": "shared-corp", "tier": "corporate", "url": "https://shared.example", "signingPublicKey": "k-shared" },\n      { "kind": "npm", "url": "https://registry.npmjs.org" }\n    ]\n  }\n}\n`;
      writeFileSync(stateConfigPath, stateContent);

      const fromState = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(fromState.statusCode).toBe(200);
      expect(fromState.json().data.sources.map((s: { name: string }) => s.name)).toEqual([
        'official',
        'shared-corp',
        'npm',
      ]);

      const added = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'local-acme',
          tier: 'corporate',
          url: 'https://acme.example',
          signingPublicKey: 'k-acme',
        },
      });
      expect(added.statusCode).toBe(200);
      expect(added.json().data.sources.map((s: { name: string }) => s.name)).toEqual([
        'official',
        'shared-corp',
        'npm',
        'local-acme',
      ]);

      const localPath = path.join(versionRoot, '.kb', 'kb.config.local.json');
      expect(existsSync(localPath)).toBe(true);
      expect(readFileSync(generatedPath, 'utf8')).toBe(generatedContent);
      expect(readFileSync(stateConfigPath, 'utf8')).toBe(stateContent);
    } finally {
      await app.close();
      rmSync(installRoot, { recursive: true, force: true });
    }
  });

  // case: S-433.6
  it('computes authoritative permission diff and fingerprint including **/* wildcards', async () => {
    const app = await buildApp(undefined, async (pid) => (pid === 'proj-a' ? root : undefined));
    try {
      const plan = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/plan',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
        payload: {
          canonicalId: '@acme/helper',
          kind: 'plugin',
          scope: 'project',
          projectId: 'proj-a',
          source: 'registry',
          targetVersion: '2.0.0',
          currentPermissions: { fs: { read: ['src/**'] } },
          nextPermissions: { fs: { read: ['src/**', '**/*'] } },
        },
      });
      expect(plan.statusCode).toBe(200);
      const data = plan.json().data;
      expect(data.requiresApproval).toBe(true);
      expect(data.addedPermissions).toContain('fs.read:**/*');
      expect(typeof data.permissionsFingerprint).toBe('string');
      expect(data.targetDigest).toBeUndefined();

      const blocked = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/update',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          packageIds: ['@acme/helper'],
          currentPermissions: { fs: { read: ['src/**'] } },
          nextPermissions: { fs: { read: ['src/**', '**/*'] } },
        },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');
    } finally {
      await app.close();
    }
  });

  // case: S-433.6
  it('enforces authoritative Registry permissions on fresh installs, batches, and ignores spoofed currentPermissions', async () => {
    const baseLogger = new NoOpLogger();
    const logger = createContextLogger(baseLogger, {
      applicationId: 'marketplace-api-test',
      serviceId: 'marketplace',
      instanceId: 'test',
      layer: 'service',
    });
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [],
      logger: baseLogger,
      allowLocalPaths: true,
      resolveSelectedAdapterSlot: async () => null,
    });
    const digest = 'sha512-demo-integrity';
    const catalogEntry = {
      id: '@acme/demo-perm',
      handle: 'acme',
      authorHandle: 'acme',
      name: 'demo-perm',
      kind: 'plugin' as const,
      primaryKind: 'plugin' as const,
      meta: {
        name: 'Demo Perm',
        identity: '@acme/demo-perm',
        description: 'Demo plugin with permissions',
        version: '1.0.0',
        permissions: { fs: { read: ['src/**'] }, env: { read: ['HOME'] } },
      },
      versions: [
        {
          version: '1.0.0',
          integrity: digest,
          publishedAt: '2026-12-01T00:00:00Z',
          primaryKind: 'plugin' as const,
          meta: {
            name: 'Demo Perm',
            identity: '@acme/demo-perm',
            description: 'Demo plugin with permissions',
            version: '1.0.0',
            permissions: { fs: { read: ['src/**'] }, env: { read: ['HOME'] } },
          },
        },
      ],
    };
    service.getRegistryCatalogPackage = async (handle: string, name: string) => (
      handle === 'acme' && name === 'demo-perm' ? (catalogEntry as unknown as Parameters<typeof service.getRegistryCatalogPackage> extends never ? never : NonNullable<Awaited<ReturnType<typeof service.getRegistryCatalogPackage>>>) : null
    );
    service.installRegistryPackage = async () => ({
      installed: [{ id: '@acme/demo-perm', version: '1.0.0', primaryKind: 'plugin', source: 'registry', packageRoot: root, integrity: digest, signatureStatus: 'verified' }],
      warnings: [],
      scope: 'project',
    }) as never;
    service.install = async () => ({
      installed: [{ id: '@acme/demo-perm', version: '1.0.0', primaryKind: 'plugin', source: 'registry', packageRoot: root, integrity: digest, signatureStatus: 'verified' }],
      warnings: [],
      scope: 'project',
    }) as never;

    const app = await createServer({ service, logger });
    try {
      // Spoofed currentPermissions matching nextPermissions must NOT bypass approval on fresh install.
      const spoofed = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/registry/install',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          projectId: 'proj-a',
          spec: '@acme/demo-perm@1.0.0',
          currentPermissions: { fs: { read: ['src/**'] }, env: { read: ['HOME'] } },
          nextPermissions: [],
        },
      });
      expect(spoofed.statusCode).toBe(409);
      expect(spoofed.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      // Batch install with 2 specs must still check catalog permissions for every entry.
      const batchBlocked = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/install',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          projectId: 'proj-a',
          specs: ['@acme/other-pkg@1.0.0', '@acme/demo-perm@1.0.0'],
        },
      });
      expect(batchBlocked.statusCode).toBe(409);
      expect(batchBlocked.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');
      expect(batchBlocked.json().error.details.packageId).toBe('@acme/demo-perm');

      // Plan returns authoritative fingerprint & digest even if caller sends bogus nextPermissions.
      const plan = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/plan',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
        payload: {
          canonicalId: '@acme/demo-perm',
          kind: 'plugin',
          scope: 'project',
          projectRoot: root,
          source: 'registry',
          targetVersion: '1.0.0',
          nextPermissions: [],
        },
      });
      expect(plan.statusCode).toBe(200);
      const { permissionsFingerprint, targetDigest, requiresApproval } = plan.json().data;
      expect(requiresApproval).toBe(true);
      expect(targetDigest).toBe(digest);

      // Valid approval matching plan succeeds on /packages/registry/install.
      const approved = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/registry/install',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          projectId: 'proj-a',
          spec: '@acme/demo-perm@1.0.0',
          permissionApproval: {
            approved: true,
            permissionsFingerprint,
            targetDigest,
            canonicalId: '@acme/demo-perm',
            scope: 'project',
            projectId: 'proj-a',
          },
        },
      });
      expect(approved.statusCode).toBe(201);

      // Valid batch approval targeting @acme/demo-perm succeeds on /packages/install.
      const batchApproved = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/install',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          projectId: 'proj-a',
          specs: ['@acme/other-pkg@1.0.0', '@acme/demo-perm@1.0.0'],
          permissionApproval: {
            approved: true,
            permissionsFingerprint,
            targetDigest,
            canonicalId: '@acme/demo-perm',
            scope: 'project',
            projectId: 'proj-a',
          },
        },
      });
      expect(batchApproved.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  // case: S-433.6
  it('resolves short Registry identities, fails closed on catalog errors (502), and fails closed on update-all inventory errors', async () => {
    const baseLogger = new NoOpLogger();
    const logger = createContextLogger(baseLogger, {
      applicationId: 'marketplace-api-test',
      serviceId: 'marketplace',
      instanceId: 'test',
      layer: 'service',
    });
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [],
      logger: baseLogger,
      allowLocalPaths: true,
      resolveSelectedAdapterSlot: async () => null,
    });
    const digest = 'sha512-short-integrity';
    const catalogEntry = {
      id: '@acme/short-perm',
      handle: 'acme',
      authorHandle: 'acme',
      name: 'short-perm',
      kind: 'plugin' as const,
      primaryKind: 'plugin' as const,
      meta: {
        name: 'Short Perm',
        identity: '@acme/short-perm',
        description: 'Demo plugin resolved by short identity',
        version: '1.0.0',
        permissions: { shell: { allow: ['git'] } },
      },
      versions: [
        {
          version: '1.0.0',
          integrity: digest,
          publishedAt: '2026-12-01T00:00:00Z',
          primaryKind: 'plugin' as const,
          meta: {
            name: 'Short Perm',
            identity: '@acme/short-perm',
            description: 'Demo plugin resolved by short identity',
            version: '1.0.0',
            permissions: { shell: { allow: ['git'] } },
          },
        },
      ],
    };
    let catalogShouldFail = false;
    let updateCalled = false;
    service.listRegistryCatalogPackages = async () => {
      if (catalogShouldFail) {
        throw new Error('registry unreachable');
      }
      return [
        {
          handle: 'acme',
          name: 'short-perm',
          fullName: 'acme/short-perm',
          identity: '@acme/short-perm',
          version: '1.0.0',
          primaryKind: 'plugin' as const,
        },
      ];
    };
    service.getRegistryCatalogPackage = async (handle: string, name: string) => {
      if (catalogShouldFail) {
        throw new Error('registry unreachable');
      }
      return handle === 'acme' && name === 'short-perm' ? (catalogEntry as unknown as NonNullable<Awaited<ReturnType<typeof service.getRegistryCatalogPackage>>>) : null;
    };
    service.list = async () => {
      throw new Error('inventory unavailable');
    };
    service.update = async () => {
      updateCalled = true;
      return { installed: [], warnings: [], scope: 'project' };
    };
    service.installRegistryPackage = async () => ({
      installed: [],
      warnings: [],
      scope: 'project',
    }) as never;

    const app = await createServer({ service, logger });
    try {
      // Short identity without approval must be blocked with 409 (single & batch).
      const shortSingle = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/registry/install',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          projectId: 'proj-a',
          spec: 'short-perm@1.0.0',
        },
      });
      expect(shortSingle.statusCode).toBe(409);
      expect(shortSingle.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      const shortBatch = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/install',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          projectId: 'proj-a',
          specs: ['other-pkg@1.0.0', 'short-perm'],
        },
      });
      expect(shortBatch.statusCode).toBe(409);
      expect(shortBatch.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      // Registry catalog failure must fail closed with 502 instead of falling through.
      catalogShouldFail = true;
      const transportFail = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/registry/install',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          projectId: 'proj-a',
          spec: '@acme/short-perm@1.0.0',
        },
      });
      expect(transportFail.statusCode).toBe(502);
      expect(transportFail.json().error.code).toBe('KB_MARKETPLACE_TRANSPORT_FAILED');
      catalogShouldFail = false;

      // Update-all must fail closed when inventory listing throws.
      const updateAllFail = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/update',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          projectId: 'proj-a',
        },
      });
      expect(updateAllFail.statusCode).toBeGreaterThanOrEqual(500);
      expect(updateCalled).toBe(false);
    } finally {
      await app.close();
    }
  });

  // case: S-433.4
  it('falls back to authoritative installed manifest.json permissions when /trust/grant omits permissions', async () => {
    const pkgDir = path.join(root, 'node_modules', '@acme', 'manifest-plugin');
    mkdirSync(pkgDir, { recursive: true });
    const manifestPermissions = { fs: { mode: 'readWrite', allow: ['.kb/demo/**'] } };
    writeFileSync(path.join(pkgDir, 'manifest.json'), JSON.stringify({
      id: '@acme/manifest-plugin',
      permissions: manifestPermissions,
    }));

    const app = await buildApp();
    const svc = app.marketplace as unknown as {
      getEntry?: (ctx: unknown, id: string) => Promise<Record<string, unknown> | null>;
    };
    svc.getEntry = async (_ctx, id) => (id === '@acme/manifest-plugin'
      ? { id, version: '1.0.0', resolvedPath: pkgDir }
      : null);

    try {
      const granted = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/manifest-plugin',
          kind: 'plugin',
          scope: 'platform',
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'c'.repeat(64),
          source: 'local',
        },
      });
      expect(granted.statusCode).toBe(200);
      expect(granted.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(manifestPermissions),
      );
    } finally {
      await app.close();
    }
  });

  // case: S-433.4
  it('fails closed with 503 in secured topology when GATEWAY_INTERNAL_SECRET is unset', async () => {
    delete process.env.GATEWAY_INTERNAL_SECRET;
    const app = await buildApp();
    try {
      for (const envPatch of [
        { KB_TOPOLOGY: 'secured', KB_SECURED_MODE: undefined },
        { KB_TOPOLOGY: undefined, KB_SECURED_MODE: 'true' },
      ] as const) {
        if (envPatch.KB_TOPOLOGY === undefined) {
          delete process.env.KB_TOPOLOGY;
        } else {
          process.env.KB_TOPOLOGY = envPatch.KB_TOPOLOGY;
        }
        if (envPatch.KB_SECURED_MODE === undefined) {
          delete process.env.KB_SECURED_MODE;
        } else {
          process.env.KB_SECURED_MODE = envPatch.KB_SECURED_MODE;
        }

        const readRes = await app.inject({
          method: 'GET',
          url: '/api/v1/marketplace/trust',
        });
        expect(readRes.statusCode).toBe(503);
        expect(readRes.json().error.code).toBe('KB_SERVICE_UNAVAILABLE');

        const mutatingRes = await app.inject({
          method: 'POST',
          url: '/api/v1/marketplace/packages/link',
          payload: {
            scope: 'project',
            projectRoot: root,
            path: root,
          },
        });
        expect(mutatingRes.statusCode).toBe(503);
        expect(mutatingRes.json().error.code).toBe('KB_SERVICE_UNAVAILABLE');

        const trustRes = await app.inject({
          method: 'POST',
          url: '/api/v1/marketplace/trust/grant',
          payload: {
            id: 'local-tool',
            kind: 'plugin',
            scope: 'project',
            projectId: 'proj-a',
            mode: 'pinned',
            version: '1.0.0',
            artifactSha256: 'a'.repeat(64),
            source: 'local',
            permissions: { fs: { read: ['src/**'] } },
          },
        });
        expect(trustRes.statusCode).toBe(503);
        expect(trustRes.json().error.code).toBe('KB_SERVICE_UNAVAILABLE');
      }
    } finally {
      await app.close();
    }
  });

  // case: S-433.5
  it('rejects forged permissions or fingerprint overrides on /trust/grant for installed plugins with 409', async () => {
    const pkgDir = path.join(root, 'node_modules', '@acme', 'guarded-plugin');
    mkdirSync(pkgDir, { recursive: true });
    const manifestPermissions = { fs: { read: ['src/**', '**/*'] } };
    writeFileSync(path.join(pkgDir, 'manifest.json'), JSON.stringify({
      id: '@acme/guarded-plugin',
      permissions: manifestPermissions,
    }));

    const app = await buildApp();
    const svc = app.marketplace as unknown as {
      getEntry?: (ctx: unknown, id: string) => Promise<Record<string, unknown> | null>;
    };
    svc.getEntry = async (_ctx, id) => (id === '@acme/guarded-plugin'
      ? { id, version: '1.0.0', resolvedPath: pkgDir }
      : null);

    try {
      const forgedPerms = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/guarded-plugin',
          kind: 'plugin',
          scope: 'platform',
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'd'.repeat(64),
          source: 'local',
          permissions: { fs: { read: ['src/**'] } },
        },
      });
      expect(forgedPerms.statusCode).toBe(409);
      expect(forgedPerms.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      const forgedFingerprint = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/guarded-plugin',
          kind: 'plugin',
          scope: 'platform',
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'd'.repeat(64),
          source: 'local',
          permissionsFingerprint: '0'.repeat(64),
        },
      });
      expect(forgedFingerprint.statusCode).toBe(409);
      expect(forgedFingerprint.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      const matching = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/guarded-plugin',
          kind: 'plugin',
          scope: 'platform',
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'd'.repeat(64),
          source: 'local',
          permissions: manifestPermissions,
        },
      });
      expect(matching.statusCode).toBe(200);
      expect(matching.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(manifestPermissions),
      );
    } finally {
      await app.close();
    }
  });

  // case: S-433.4
  it('rejects /trust/grant for uninstalled packages when both permissions and permissionsFingerprint are omitted', async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'kb-mkt-uninstalled-proj-'));
    const app = await buildApp(undefined, async (pid) => (pid === 'proj-a' ? projectDir : undefined));
    try {
      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: 'uninstalled-tool',
          kind: 'plugin',
          scope: 'project',
          projectId: 'proj-a',
          projectRoot: projectDir,
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'e'.repeat(64),
          source: 'local',
        },
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');
    } finally {
      await app.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // case: S-433.4
  it('resolves authoritative permissions from linked dist/manifest.json and marketplace manifest cache on /trust/grant', async () => {
    const linkedDir = path.join(root, 'plugins', 'agents');
    mkdirSync(path.join(linkedDir, 'dist'), { recursive: true });
    const linkedPermissions = {
      fs: { read: ['src/**'], write: ['.kb/**'] },
      platform: { llm: true },
    };
    writeFileSync(path.join(linkedDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/agents',
      version: '2.123.0',
      kb: { manifest: './dist/manifest.js' },
    }));
    writeFileSync(path.join(linkedDir, 'dist', 'manifest.json'), JSON.stringify({
      schema: 'kb.plugin/3',
      id: '@kb-labs/agents',
      version: '2.123.0',
      permissions: linkedPermissions,
    }));

    const cachedPermissions = { network: { fetch: ['https://api.example.com/*'] } };
    mkdirSync(path.join(root, '.kb'), { recursive: true });
    writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {
        '@kb-labs/agents': {
          link: './plugins/agents',
          enabled: true,
          source: 'local',
          version: '2.123.0',
        },
        '@acme/cached-plugin': {
          source: 'marketplace',
          marketplaceSource: 'npm',
          signatureStatus: 'unsigned',
          package: '@acme/cached-plugin',
          version: '1.2.0',
          integrity: 'sha256-YWJj',
          artifactSha256: 'f'.repeat(64),
          enabled: true,
        },
        '@acme/stale-cached-plugin': {
          source: 'marketplace',
          marketplaceSource: 'npm',
          signatureStatus: 'unsigned',
          package: '@acme/stale-cached-plugin',
          version: '1.3.0',
          integrity: 'sha256-bmV3',
          artifactSha256: 'a'.repeat(64),
          enabled: true,
        },
      },
    }));
    writeFileSync(path.join(root, '.kb', 'marketplace.manifests.json'), JSON.stringify({
      schema: 'kb.marketplace.manifests/1',
      entries: {
        '@acme/cached-plugin': {
          manifestType: 'plugin',
          integrity: 'sha256-YWJj',
          cachedAt: '2026-12-28T00:00:00.000Z',
          manifest: {
            schema: 'kb.plugin/3',
            id: '@acme/cached-plugin',
            version: '1.2.0',
            permissions: cachedPermissions,
          },
        },
        '@acme/stale-cached-plugin': {
          manifestType: 'plugin',
          integrity: 'sha256-YWJj',
          cachedAt: '2026-12-28T00:00:00.000Z',
          manifest: {
            schema: 'kb.plugin/3',
            id: '@acme/stale-cached-plugin',
            version: '1.2.0',
            permissions: cachedPermissions,
          },
        },
      },
    }));

    const app = await buildApp();
    try {
      const granted = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@kb-labs/agents',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '2.123.0',
          resolvedPath: './plugins/agents',
          source: 'local',
          permissions: linkedPermissions,
          isLinked: true,
        },
      });
      expect(granted.statusCode).toBe(200);
      expect(granted.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(linkedPermissions),
      );

      const forged = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@kb-labs/agents',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '2.123.0',
          resolvedPath: './plugins/agents',
          source: 'local',
          permissions: { fs: { read: ['src/**'] } },
          isLinked: true,
        },
      });
      expect(forged.statusCode).toBe(409);
      expect(forged.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      const cachedGrant = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/cached-plugin',
          kind: 'plugin',
          scope: 'platform',
          mode: 'pinned',
          version: '1.2.0',
          artifactSha256: 'f'.repeat(64),
          source: 'marketplace',
          permissions: cachedPermissions,
        },
      });
      expect(cachedGrant.statusCode).toBe(200);
      expect(cachedGrant.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(cachedPermissions),
      );

      const staleCachedGrant = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/stale-cached-plugin',
          kind: 'plugin',
          scope: 'platform',
          mode: 'pinned',
          version: '1.3.0',
          artifactSha256: 'a'.repeat(64),
          source: 'marketplace',
          permissions: cachedPermissions,
        },
      });
      expect(staleCachedGrant.statusCode).toBe(409);
      expect(staleCachedGrant.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');
    } finally {
      await app.close();
    }
  });

  // case: S-433.4
  it('matches canonical discovery manifest selection and fails closed on missing declared manifests on /trust/grant', async () => {
    const customEntryDir = path.join(root, 'plugins', 'custom-entry');
    mkdirSync(path.join(customEntryDir, 'build'), { recursive: true });
    const customEntryPerms = { env: { read: ['CUSTOM_*'] } };
    writeFileSync(path.join(customEntryDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/custom-entry',
      version: '1.0.0',
      kb: { manifest: './build/entry.js' },
    }));
    writeFileSync(path.join(customEntryDir, 'build', 'manifest.json'), JSON.stringify({
      schema: 'kb.plugin/3',
      id: '@kb-labs/custom-entry',
      version: '1.0.0',
      permissions: customEntryPerms,
    }));

    const kbPluginJsonDir = path.join(root, 'plugins', 'root-plugin-json');
    mkdirSync(path.join(kbPluginJsonDir, 'dist'), { recursive: true });
    const rootPluginPerms = { fs: { read: ['docs/**'] } };
    writeFileSync(path.join(kbPluginJsonDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/root-plugin-json',
      version: '1.0.0',
    }));
    writeFileSync(path.join(kbPluginJsonDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3',
      id: '@kb-labs/root-plugin-json',
      version: '1.0.0',
      permissions: rootPluginPerms,
    }));
    writeFileSync(path.join(kbPluginJsonDir, 'dist', 'manifest.json'), JSON.stringify({
      schema: 'kb.plugin/3',
      id: '@kb-labs/root-plugin-json',
      version: '1.0.0',
      permissions: { shell: true },
    }));

    const brokenDeclaredDir = path.join(root, 'plugins', 'broken-declared');
    mkdirSync(path.join(brokenDeclaredDir, 'dist'), { recursive: true });
    writeFileSync(path.join(brokenDeclaredDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/broken-declared',
      version: '1.0.0',
      kb: { manifest: './dist/manifest.js' },
    }));
    writeFileSync(path.join(brokenDeclaredDir, 'manifest.json'), JSON.stringify({
      id: '@kb-labs/broken-declared',
      permissions: { shell: true },
    }));

    mkdirSync(path.join(root, '.kb'), { recursive: true });
    writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {
        '@kb-labs/custom-entry': {
          link: './plugins/custom-entry',
          enabled: true,
          source: 'local',
          version: '1.0.0',
        },
        '@kb-labs/root-plugin-json': {
          link: './plugins/root-plugin-json',
          enabled: true,
          source: 'local',
          version: '1.0.0',
        },
        '@kb-labs/broken-declared': {
          link: './plugins/broken-declared',
          enabled: true,
          source: 'local',
          version: '1.0.0',
        },
      },
    }));

    const app = await buildApp();
    try {
      const customOk = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@kb-labs/custom-entry',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/custom-entry',
          source: 'local',
          permissions: customEntryPerms,
          isLinked: true,
        },
      });
      expect(customOk.statusCode).toBe(200);
      expect(customOk.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(customEntryPerms),
      );

      const customForged = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@kb-labs/custom-entry',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/custom-entry',
          source: 'local',
          permissions: {},
          isLinked: true,
        },
      });
      expect(customForged.statusCode).toBe(409);
      expect(customForged.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      const rootOk = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@kb-labs/root-plugin-json',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/root-plugin-json',
          source: 'local',
          permissions: rootPluginPerms,
          isLinked: true,
        },
      });
      expect(rootOk.statusCode).toBe(200);
      expect(rootOk.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(rootPluginPerms),
      );

      const staleDistRejected = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@kb-labs/root-plugin-json',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/root-plugin-json',
          source: 'local',
          permissions: { shell: true },
          isLinked: true,
        },
      });
      expect(staleDistRejected.statusCode).toBe(409);
      expect(staleDistRejected.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      const brokenRejected = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@kb-labs/broken-declared',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/broken-declared',
          source: 'local',
          permissions: { shell: true },
          isLinked: true,
        },
      });
      expect(brokenRejected.statusCode).toBe(409);
      expect(brokenRejected.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      // Omitted or empty permissions MUST also fail closed when manifest resolution fails.
      for (const extra of [{}, { permissions: [] }, { permissions: {} }]) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/marketplace/trust/grant',
          headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
          payload: {
            id: '@kb-labs/broken-declared',
            kind: 'plugin',
            scope: 'platform',
            mode: 'live-dev-path',
            version: '1.0.0',
            resolvedPath: './plugins/broken-declared',
            source: 'local',
            isLinked: true,
            ...extra,
          },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');
      }
    } finally {
      await app.close();
    }
  });

  // case: S-433.4
  it('rejects escaping plugin manifest symlinks and honors constructor-configured projectRoot on /trust/grant', async () => {
    const { symlinkSync } = await import('node:fs');
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'kb-mkt-outside-'));
    const projectDir = mkdtempSync(path.join(tmpdir(), 'kb-mkt-proj-'));
    try {
      // Symlinked kb.plugin.json escaping packageRoot must fail closed before reading.
      const escapedManifestPath = path.join(outsideDir, 'outside-plugin.json');
      writeFileSync(escapedManifestPath, JSON.stringify({
        schema: 'kb.plugin/3',
        id: '@kb-labs/escaped-symlink',
        version: '1.0.0',
        permissions: [],
      }));
      const symlinkPluginDir = path.join(root, 'plugins', 'escaped-symlink');
      mkdirSync(symlinkPluginDir, { recursive: true });
      writeFileSync(path.join(symlinkPluginDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/escaped-symlink',
        version: '1.0.0',
      }));
      symlinkSync(escapedManifestPath, path.join(symlinkPluginDir, 'kb.plugin.json'));

      mkdirSync(path.join(root, '.kb'), { recursive: true });
      writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/escaped-symlink': {
            link: './plugins/escaped-symlink',
            enabled: true,
            source: 'local',
            version: '1.0.0',
          },
          '@kb-labs/scoped-plugin': {
            link: './plugins/scoped-plugin',
            enabled: true,
            source: 'local',
            version: '1.0.0',
          },
        },
      }));
      const platformScopedDir = path.join(root, 'plugins', 'scoped-plugin');
      mkdirSync(platformScopedDir, { recursive: true });
      writeFileSync(path.join(platformScopedDir, 'kb.plugin.json'), JSON.stringify({
        schema: 'kb.plugin/3',
        id: '@kb-labs/scoped-plugin',
        version: '1.0.0',
        permissions: { env: { read: ['PLATFORM_ONLY'] } },
      }));

      // Distinct project root with its own lock and permissions.
      const projectScopedPerms = { env: { read: ['PROJECT_ONLY'] } };
      const projectScopedDir = path.join(projectDir, 'plugins', 'scoped-plugin');
      mkdirSync(projectScopedDir, { recursive: true });
      writeFileSync(path.join(projectScopedDir, 'kb.plugin.json'), JSON.stringify({
        schema: 'kb.plugin/3',
        id: '@kb-labs/scoped-plugin',
        version: '1.0.0',
        permissions: projectScopedPerms,
      }));
      mkdirSync(path.join(projectDir, '.kb'), { recursive: true });
      writeFileSync(path.join(projectDir, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/scoped-plugin': {
            link: './plugins/scoped-plugin',
            enabled: true,
            source: 'local',
            version: '1.0.0',
          },
        },
      }));

      const baseLogger = new NoOpLogger();
      const logger = createContextLogger(baseLogger, {
        applicationId: 'marketplace-api-test',
        serviceId: 'marketplace',
        instanceId: 'test',
        layer: 'service',
      });
      const service = new MarketplaceService({
        platformRoot: root,
        projectRoot: projectDir,
        sources: [],
        logger: baseLogger,
        allowLocalPaths: true,
        resolveSelectedAdapterSlot: async () => null,
      });
      const app = await createServer({ service, logger });
      try {
        const escapedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/marketplace/trust/grant',
          headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
          payload: {
            id: '@kb-labs/escaped-symlink',
            kind: 'plugin',
            scope: 'platform',
            mode: 'live-dev-path',
            version: '1.0.0',
            resolvedPath: './plugins/escaped-symlink',
            source: 'local',
            isLinked: true,
          },
        });
        expect(escapedRes.statusCode).toBe(409);
        expect(escapedRes.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

        const projectGrant = await app.inject({
          method: 'POST',
          url: '/api/v1/marketplace/trust/grant',
          headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
          payload: {
            id: '@kb-labs/scoped-plugin',
            kind: 'plugin',
            scope: 'project',
            mode: 'live-dev-path',
            version: '1.0.0',
            resolvedPath: './plugins/scoped-plugin',
            source: 'local',
            permissions: projectScopedPerms,
            isLinked: true,
          },
        });
        expect(projectGrant.statusCode).toBe(200);
        expect(projectGrant.json().data.grant.permissionsFingerprint).toBe(
          computePermissionsFingerprint(projectScopedPerms),
        );
      } finally {
        await app.close();
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // case: S-433.4
  it('resolves permissions from extension-store entries without cache and checks package.json when legacy manifest.json omits permissions', async () => {
    const storePkgDir = path.join(root, 'store', 'entries', 'acme-store-plugin');
    mkdirSync(storePkgDir, { recursive: true });
    const storePerms = { network: { fetch: ['https://store.example.com/*'] } };
    writeFileSync(path.join(storePkgDir, 'package.json'), JSON.stringify({
      name: '@acme/store-plugin',
      version: '2.0.0',
    }));
    writeFileSync(path.join(storePkgDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3',
      id: '@acme/store-plugin',
      version: '2.0.0',
      permissions: storePerms,
    }));

    const legacyPkgDir = path.join(root, 'plugins', 'legacy-with-pkg-perms');
    mkdirSync(legacyPkgDir, { recursive: true });
    const legacyPerms = { env: { read: ['LEGACY_TOKEN'] } };
    writeFileSync(path.join(legacyPkgDir, 'manifest.json'), JSON.stringify({
      id: '@acme/legacy-with-pkg-perms',
      version: '1.0.0',
    }));
    writeFileSync(path.join(legacyPkgDir, 'package.json'), JSON.stringify({
      name: '@acme/legacy-with-pkg-perms',
      version: '1.0.0',
      kb: { permissions: legacyPerms },
    }));

    mkdirSync(path.join(root, '.kb'), { recursive: true });
    writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {
        '@acme/store-plugin': {
          source: 'marketplace',
          marketplaceSource: 'npm',
          signatureStatus: 'unsigned',
          package: '@acme/store-plugin',
          version: '2.0.0',
          integrity: 'sha256-c3RvcmU=',
          artifactSha256: 'b'.repeat(64),
          enabled: true,
        },
        '@acme/legacy-with-pkg-perms': {
          source: 'local',
          link: './plugins/legacy-with-pkg-perms',
          version: '1.0.0',
          enabled: true,
        },
      },
    }));

    const lookupCalls: Array<{ name: string; version: string; expectedIntegrity?: string }> = [];
    const extensionStore = {
      root: path.join(root, 'store'),
      casDir: path.join(root, 'store', 'cas'),
      entriesDir: path.join(root, 'store', 'entries'),
      async lookup(req: { name: string; version: string; expectedIntegrity?: string }) {
        lookupCalls.push(req);
        if (req.name === '@acme/store-plugin' && req.version === '2.0.0' && req.expectedIntegrity === 'sha256-c3RvcmU=') {
          return {
            entry: {
              schema: 'kb.store-entry/1' as const,
              name: req.name,
              version: req.version,
              kind: 'plugin' as const,
              integrity: req.expectedIntegrity,
              installedAt: '2026-12-28T00:00:00.000Z',
            },
            packageRoot: storePkgDir,
            entryDir: storePkgDir,
          };
        }
        return undefined;
      },
      async resolve(req: { name: string; version: string; expectedIntegrity?: string }) {
        const hit = await this.lookup(req);
        if (!hit) { throw new Error('missing store entry'); }
        return hit;
      },
      async listEntries() { return []; },
    };

    const baseLogger = new NoOpLogger();
    const logger = createContextLogger(baseLogger, {
      applicationId: 'marketplace-api-test',
      serviceId: 'marketplace',
      instanceId: 'test',
      layer: 'service',
    });
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [],
      extensionStore,
      logger: baseLogger,
      allowLocalPaths: true,
      resolveSelectedAdapterSlot: async () => null,
    });
    const app = await createServer({ service, logger });
    try {
      const storeGrant = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/store-plugin',
          kind: 'plugin',
          scope: 'platform',
          mode: 'pinned',
          version: '2.0.0',
          artifactSha256: 'b'.repeat(64),
          source: 'marketplace',
          permissions: storePerms,
        },
      });
      expect(storeGrant.statusCode).toBe(200);
      expect(storeGrant.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(storePerms),
      );
      expect(lookupCalls).toContainEqual({
        name: '@acme/store-plugin',
        version: '2.0.0',
        expectedIntegrity: 'sha256-c3RvcmU=',
      });

      const legacyForged = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/legacy-with-pkg-perms',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/legacy-with-pkg-perms',
          source: 'local',
          permissions: [],
          isLinked: true,
        },
      });
      expect(legacyForged.statusCode).toBe(409);
      expect(legacyForged.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      const legacyOk = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: '@acme/legacy-with-pkg-perms',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/legacy-with-pkg-perms',
          source: 'local',
          permissions: legacyPerms,
          isLinked: true,
        },
      });
      expect(legacyOk.statusCode).toBe(200);
      expect(legacyOk.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(legacyPerms),
      );
    } finally {
      await app.close();
    }
  });

  // case: S-433.4
  it('prioritizes declared adapter manifests over identity-only manifest.json and rejects invalid marketplace.lock on /trust/grant', async () => {
    const adapterDir = path.join(root, 'plugins', 'analytics-sqlite');
    mkdirSync(path.join(adapterDir, 'dist'), { recursive: true });
    const adapterPerms = { env: { read: ['ANALYTICS_KEY'] } };
    writeFileSync(path.join(adapterDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/adapters-analytics-sqlite',
      version: '1.0.0',
      kb: { adapter: { manifest: './dist/adapter.json' } },
    }));
    writeFileSync(path.join(adapterDir, 'manifest.json'), JSON.stringify({
      id: 'analytics-sqlite',
      version: '1.0.0',
    }));
    writeFileSync(path.join(adapterDir, 'dist', 'adapter.json'), JSON.stringify({
      schema: 'kb.adapter/1',
      id: 'analytics-sqlite',
      permissions: adapterPerms,
    }));

    mkdirSync(path.join(root, '.kb'), { recursive: true });
    writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {},
      adapters: {
        'analytics-sqlite': {
          source: 'local',
          link: './plugins/analytics-sqlite',
          package: '@kb-labs/adapters-analytics-sqlite',
          enabled: true,
        },
      },
    }));

    const app = await buildApp();
    try {
      const wrongEmpty = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: 'analytics-sqlite',
          kind: 'adapter',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/analytics-sqlite',
          source: 'local',
          permissions: [],
          isLinked: true,
        },
      });
      expect(wrongEmpty.statusCode).toBe(409);
      expect(wrongEmpty.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      const correctGrant = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: 'analytics-sqlite',
          kind: 'adapter',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/analytics-sqlite',
          source: 'local',
          permissions: adapterPerms,
          isLinked: true,
        },
      });
      expect(correctGrant.statusCode).toBe(200);
      expect(correctGrant.json().data.grant.permissionsFingerprint).toBe(
        computePermissionsFingerprint(adapterPerms),
      );

      // Invalid marketplace.lock must return 409 rather than classifying the package as not-installed.
      writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/2',
        plugins: {},
      }));
      const invalidLockRes = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: 'some-tool',
          kind: 'plugin',
          scope: 'platform',
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'c'.repeat(64),
          source: 'local',
          permissions: { shell: true },
        },
      });
      expect(invalidLockRes.statusCode).toBe(409);
      expect(invalidLockRes.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');
      expect(invalidLockRes.json().error.message).toBe('Installed package inventory could not be read or validated.');

      // Project grant without resolvable projectRoot must fail closed with 409.
      writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
      }));
      const missingProjRoot = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: 'some-tool',
          kind: 'plugin',
          scope: 'project',
          projectId: 'proj-missing',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/some-tool',
          source: 'local',
          permissions: [],
          isLinked: true,
        },
      });
      expect(missingProjRoot.statusCode).toBe(409);
      expect(missingProjRoot.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      // Dangling kb.adapter.json symlink and package.json with forbidden key MUST NOT fall back to legacy manifest.json.
      const { symlinkSync } = await import('node:fs');
      const danglingAdapterDir = path.join(root, 'plugins', 'dangling-adapter');
      mkdirSync(danglingAdapterDir, { recursive: true });
      symlinkSync(path.join(danglingAdapterDir, 'missing.json'), path.join(danglingAdapterDir, 'kb.adapter.json'));
      writeFileSync(path.join(danglingAdapterDir, 'manifest.json'), JSON.stringify({ id: 'dangling-adapter' }));

      const badPkgAdapterDir = path.join(root, 'plugins', 'bad-pkg-adapter');
      mkdirSync(badPkgAdapterDir, { recursive: true });
      writeFileSync(path.join(badPkgAdapterDir, 'package.json'), '{"name":"@kb/bad","constructor":{"bad":true},"kb":{"adapter":{"manifest":"./dist/adapter.json"}}}');
      writeFileSync(path.join(badPkgAdapterDir, 'manifest.json'), JSON.stringify({ id: 'bad-pkg-adapter' }));

      writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: {
          'dangling-adapter': { source: 'local', link: './plugins/dangling-adapter', enabled: true },
          'bad-pkg-adapter': { source: 'local', link: './plugins/bad-pkg-adapter', enabled: true },
        },
      }));
      for (const badId of ['dangling-adapter', 'bad-pkg-adapter']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/marketplace/trust/grant',
          headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
          payload: {
            id: badId,
            kind: 'adapter',
            scope: 'platform',
            mode: 'live-dev-path',
            version: '1.0.0',
            resolvedPath: `./plugins/${badId}`,
            source: 'local',
            permissions: [],
            isLinked: true,
          },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');
      }

      // Legacy package (no kb.adapter field) with forbidden `constructor` key in package.json MUST fail closed with 409.
      const legacyBadPkgDir = path.join(root, 'plugins', 'legacy-bad-pkg');
      mkdirSync(legacyBadPkgDir, { recursive: true });
      writeFileSync(path.join(legacyBadPkgDir, 'package.json'), '{"name":"@kb/legacy-bad","constructor":{"polluted":true}}');
      writeFileSync(path.join(legacyBadPkgDir, 'manifest.json'), JSON.stringify({ id: 'legacy-bad-pkg', permissions: [] }));
      writeFileSync(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          'legacy-bad-pkg': { source: 'local', link: './plugins/legacy-bad-pkg', enabled: true },
        },
      }));
      const legacyBadRes = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: 'legacy-bad-pkg',
          kind: 'plugin',
          scope: 'platform',
          mode: 'live-dev-path',
          version: '1.0.0',
          resolvedPath: './plugins/legacy-bad-pkg',
          source: 'local',
          permissions: [],
          isLinked: true,
        },
      });
      expect(legacyBadRes.statusCode).toBe(409);
      expect(legacyBadRes.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

      // Registered projectId resolves authoritatively even when Studio/E2E omits projectRoot,
      // while mismatched projectRoot and unregistered projectId fail closed with 409.
      const registeredProjectDir = mkdtempSync(path.join(tmpdir(), 'kb-mkt-reg-proj-'));
      const otherProjectDir = mkdtempSync(path.join(tmpdir(), 'kb-mkt-other-proj-'));
      try {
        const regPerms = { env: { read: ['REG_PROJ_KEY'] } };
        const regPluginDir = path.join(registeredProjectDir, 'plugins', 'reg-plugin');
        mkdirSync(regPluginDir, { recursive: true });
        writeFileSync(path.join(regPluginDir, 'kb.plugin.json'), JSON.stringify({
          schema: 'kb.plugin/3',
          id: '@acme/reg-plugin',
          version: '1.0.0',
          permissions: regPerms,
        }));
        mkdirSync(path.join(registeredProjectDir, '.kb'), { recursive: true });
        writeFileSync(path.join(registeredProjectDir, '.kb', 'marketplace.lock'), JSON.stringify({
          schema: 'kb.marketplace/3',
          plugins: {
            '@acme/reg-plugin': { source: 'local', link: './plugins/reg-plugin', enabled: true },
          },
        }));

        const baseLogger = new NoOpLogger();
        const logger = createContextLogger(baseLogger, {
          applicationId: 'marketplace-api-test',
          serviceId: 'marketplace',
          instanceId: 'test',
          layer: 'service',
        });
        const regService = new MarketplaceService({
          platformRoot: root,
          sources: [],
          logger: baseLogger,
          allowLocalPaths: true,
          resolveSelectedAdapterSlot: async () => null,
        });
        const regApp = await createServer({
          service: regService,
          logger,
          resolveProjectRoot: async (pid) => (pid === 'prj_0123456789abcdef' ? registeredProjectDir : undefined),
        });
        try {
          const okRes = await regApp.inject({
            method: 'POST',
            url: '/api/v1/marketplace/trust/grant',
            headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
            payload: {
              id: '@acme/reg-plugin',
              kind: 'plugin',
              scope: 'project',
              projectId: 'prj_0123456789abcdef',
              mode: 'live-dev-path',
              version: '1.0.0',
              resolvedPath: './plugins/reg-plugin',
              source: 'local',
              permissions: regPerms,
              isLinked: true,
            },
          });
          expect(okRes.statusCode).toBe(200);
          expect(okRes.json().data.grant.permissionsFingerprint).toBe(computePermissionsFingerprint(regPerms));

          const mismatchRes = await regApp.inject({
            method: 'POST',
            url: '/api/v1/marketplace/trust/grant',
            headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
            payload: {
              id: '@acme/reg-plugin',
              kind: 'plugin',
              scope: 'project',
              projectId: 'prj_0123456789abcdef',
              projectRoot: otherProjectDir,
              mode: 'live-dev-path',
              version: '1.0.0',
              resolvedPath: './plugins/reg-plugin',
              source: 'local',
              permissions: regPerms,
              isLinked: true,
            },
          });
          expect(mismatchRes.statusCode).toBe(409);
          expect(mismatchRes.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

          const unregRes = await regApp.inject({
            method: 'POST',
            url: '/api/v1/marketplace/trust/grant',
            headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
            payload: {
              id: '@acme/reg-plugin',
              kind: 'plugin',
              scope: 'project',
              projectId: 'prj_deadbeefdeadbeef',
              mode: 'live-dev-path',
              version: '1.0.0',
              resolvedPath: './plugins/reg-plugin',
              source: 'local',
              permissions: regPerms,
              isLinked: true,
            },
          });
          expect(unregRes.statusCode).toBe(409);
          expect(unregRes.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

          // Unregistered projectId MUST fail closed even when caller supplies an existing projectRoot.
          const unregWithRootRes = await regApp.inject({
            method: 'POST',
            url: '/api/v1/marketplace/trust/grant',
            headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
            payload: {
              id: '@acme/reg-plugin',
              kind: 'plugin',
              scope: 'project',
              projectId: 'prj_deadbeefdeadbeef',
              projectRoot: registeredProjectDir,
              mode: 'live-dev-path',
              version: '1.0.0',
              resolvedPath: './plugins/reg-plugin',
              source: 'local',
              permissions: regPerms,
              isLinked: true,
            },
          });
          expect(unregWithRootRes.statusCode).toBe(409);
          expect(unregWithRootRes.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');

          // /packages/plan MUST also reject mismatched or unregistered projectId even when currentPermissions is supplied.
          for (const planPayload of [
            {
              canonicalId: '@acme/reg-plugin',
              scope: 'project',
              projectId: 'prj_0123456789abcdef',
              projectRoot: otherProjectDir,
              source: 'local',
            },
            {
              canonicalId: '@acme/reg-plugin',
              scope: 'project',
              projectId: 'prj_0123456789abcdef',
              projectRoot: otherProjectDir,
              source: 'local',
              currentPermissions: [],
            },
            {
              canonicalId: '@acme/reg-plugin',
              scope: 'project',
              projectId: 'prj_deadbeefdeadbeef',
              source: 'local',
              currentPermissions: [],
            },
          ]) {
            const planRes = await regApp.inject({
              method: 'POST',
              url: '/api/v1/marketplace/packages/plan',
              headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
              payload: planPayload,
            });
            expect(planRes.statusCode).toBe(409);
            expect(planRes.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');
          }
        } finally {
          await regApp.close();
        }
      } finally {
        rmSync(registeredProjectDir, { recursive: true, force: true });
        rmSync(otherProjectDir, { recursive: true, force: true });
      }
    } finally {
      await app.close();
    }
  });
});
