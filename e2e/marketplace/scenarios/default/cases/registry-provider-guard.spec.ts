import { request as playwrightRequest, test, expect, type APIRequestContext } from '@playwright/test';
import { MARKETPLACE, REGISTRY } from '@kb-labs/e2e-shared/urls.js';
import { createRegistryIdentity } from '@kb-labs/e2e-marketplace-registry/fixtures/identity.js';
import { createTestTarball, testManifestIdentity } from '@kb-labs/e2e-marketplace-registry/fixtures/create-test-tarball.js';
import { adminBearerContext, authorHandleForNamespace } from '../../../fixtures/registry-plugin.js';

type RegistryActor = Awaited<ReturnType<typeof createRegistryIdentity>>;

async function actorContext(actor: RegistryActor): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { Authorization: `Bearer ${actor.accessToken}` },
  });
}

// case: S-478.6
test('M2-01: registry install enforces RBAC and pre-commit authProvider guard in secured mode', async () => {
  const publisher = await createRegistryIdentity();
  const authorHandle = authorHandleForNamespace(publisher.namespaceId);
  const pubReq = await actorContext(publisher);
  const adminReq = await adminBearerContext();
  const pkgName = `@e2e/guard-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const identity = testManifestIdentity(pkgName);

  try {
    const tarball = createTestTarball(
      {
        name: pkgName,
        version: '1.0.0',
        description: 'Auth provider guard e2e',
        kbLabs: { adapterManifest: { implements: ['authProvider'] } },
      },
      { manifest: true },
    );
    const meta = JSON.stringify({
      meta: { name: pkgName, identity, version: '1.0.0', description: 'Auth provider guard e2e', keywords: ['e2e'] },
      primaryKind: 'plugin',
      visibility: 'public',
    });
    const published = await pubReq.post(`${REGISTRY}/api/v1/packages/publish`, {
      headers: { 'X-Author-Handle': authorHandle },
      multipart: {
        tarball: { name: `${encodeURIComponent(pkgName)}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: tarball },
        meta,
      },
    });
    expect(published.status(), await published.text()).toBe(201);

    const beforeRes = await adminReq.get(`${MARKETPLACE}/api/v1/marketplace/packages?scope=platform`);
    expect(beforeRes.status(), await beforeRes.text()).toBe(200);
    const beforeSnapshot = ((await beforeRes.json()).entries ?? []) as Array<{ id?: string; version?: string; enabled?: boolean }>;

    // Unprivileged publisher token cannot mutate marketplace packages.
    const unprivileged = await pubReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform' },
    });
    expect(unprivileged.status(), await unprivileged.text()).toBe(403);
    expect((await unprivileged.json()).error.code).toBe('KB_AUTH_FORBIDDEN');

    // Without owner-reauthenticated, authProvider target is rejected pre-commit (target-only transition).
    const denied = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform' },
    });
    expect(denied.status(), await denied.text()).toBe(403);
    expect((await denied.json()).error.code).toBe('KB_AUTH_FORBIDDEN');

    const after = await adminReq.get(`${MARKETPLACE}/api/v1/marketplace/packages?scope=platform`);
    expect(after.status(), await after.text()).toBe(200);
    const entries = ((await after.json()).entries ?? []) as Array<{ id?: string; version?: string; enabled?: boolean }>;
    expect(entries.some((entry) => entry.id === identity)).toBe(false);
    expect(entries.map((e) => ({ id: e.id, version: e.version, enabled: e.enabled })))
      .toEqual(beforeSnapshot.map((e) => ({ id: e.id, version: e.version, enabled: e.enabled })));

    // Non-auth plain version remains installable only when neither existing nor target declares authProvider.
    const plainName = `@e2e/guard-plain-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const plainIdentity = testManifestIdentity(plainName);
    const plainTarball = createTestTarball(
      { name: plainName, version: '1.0.0', description: 'Non-auth plugin' },
      { manifest: true },
    );
    const plainPublished = await pubReq.post(`${REGISTRY}/api/v1/packages/publish`, {
      headers: { 'X-Author-Handle': authorHandle },
      multipart: {
        tarball: { name: `${encodeURIComponent(plainName)}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: plainTarball },
        meta: JSON.stringify({
          meta: { name: plainName, identity: plainIdentity, version: '1.0.0', description: 'Non-auth plugin', keywords: ['e2e'] },
          primaryKind: 'plugin',
          visibility: 'public',
        }),
      },
    });
    expect(plainPublished.status(), await plainPublished.text()).toBe(201);
    const plainOk = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${plainIdentity}@1.0.0`, scope: 'platform' },
    });
    expect(plainOk.status(), await plainOk.text()).toBe(201);
    await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/uninstall`, {
      data: { packageIds: [plainIdentity], scope: 'platform' },
    });
  } finally {
    await pubReq.dispose();
    await adminReq.dispose();
  }
});
