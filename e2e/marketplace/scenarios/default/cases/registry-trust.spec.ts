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

// case: S-478.5
test('M3-01: unsigned third-party Registry package installs with untrusted status and requires trust approval', async () => {
  const publisher = await createRegistryIdentity();
  const authorHandle = authorHandleForNamespace(publisher.namespaceId);
  const pubReq = await actorContext(publisher);
  const adminReq = await adminBearerContext();
  const pkgName = `@e2e/trust-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const identity = testManifestIdentity(pkgName);

  try {
    const tarball = createTestTarball(
      { name: pkgName, version: '1.0.0', description: 'Trust policy e2e' },
      { manifest: true },
    );
    const meta = JSON.stringify({
      meta: { name: pkgName, identity, version: '1.0.0', description: 'Trust policy e2e', keywords: ['e2e'] },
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

    const installed = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform' },
    });
    expect(installed.status(), await installed.text()).toBe(201);
    const body = await installed.json();
    expect(body.installed[0]).toMatchObject({
      id: identity,
      version: '1.0.0',
      source: 'registry',
      signatureStatus: 'unsigned',
    });

    const listRes = await adminReq.get(`${MARKETPLACE}/api/v1/marketplace/packages?scope=platform`);
    expect(listRes.status()).toBe(200);
    const entry = ((await listRes.json()).entries ?? []).find((e: { id?: string }) => e.id === identity);
    expect(entry).toMatchObject({
      id: identity,
      signatureStatus: 'unsigned',
      trust: 'untrusted',
      trustApprovalRequired: true,
    });

    // Unauthorized third-party publisher cannot publish into official @kb-labs/* namespace.
    const officialAttempt = await pubReq.post(`${REGISTRY}/api/v1/packages/publish`, {
      headers: { 'X-Author-Handle': authorHandle },
      multipart: {
        tarball: {
          name: `kb-labs-forged-${Date.now()}.tgz`,
          mimeType: 'application/octet-stream',
          buffer: createTestTarball({ name: `@kb-labs/forged-${Date.now()}`, version: '1.0.0' }, { manifest: true }),
        },
        meta: JSON.stringify({
          meta: { name: 'forged', identity: `@kb-labs/forged-${Date.now()}`, version: '1.0.0', description: 'Forbidden official publish', keywords: ['e2e'] },
          primaryKind: 'plugin',
          visibility: 'public',
        }),
      },
    });
    expect(officialAttempt.status(), await officialAttempt.text()).toBe(403);
  } finally {
    await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/uninstall`, {
      data: { packageIds: [identity], scope: 'platform' },
    }).catch(() => undefined);
    await pubReq.dispose();
    await adminReq.dispose();
  }
});
