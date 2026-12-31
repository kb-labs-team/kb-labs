import { request as playwrightRequest, test, expect, type APIRequestContext } from '@playwright/test';
import { MARKETPLACE, REGISTRY } from '@kb-labs/e2e-shared/urls.js';
import { createRegistryIdentity } from '@kb-labs/e2e-marketplace-registry/fixtures/identity.js';
import { createTestTarball, testManifestIdentity } from '@kb-labs/e2e-marketplace-registry/fixtures/create-test-tarball.js';
import { adminBearerContext, authorHandleForNamespace } from '../../../fixtures/registry-plugin.js';

type RegistryActor = Awaited<ReturnType<typeof createRegistryIdentity>>;
type MarketplaceEntry = { id?: string; version?: string; source?: string; pinRevision?: string; enabled?: boolean };

async function actorContext(actor: RegistryActor): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { Authorization: `Bearer ${actor.accessToken}` },
  });
}

function uniquePkg(prefix: string): string {
  return `@e2e/${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

async function publishVersion(
  request: APIRequestContext,
  pkgName: string,
  version: string,
  authorHandle: string,
) {
  const tarball = createTestTarball(
    { name: pkgName, version, description: `Cutover e2e ${version}` },
    { manifest: true },
  );
  const meta = JSON.stringify({
    meta: { name: pkgName, identity: testManifestIdentity(pkgName), version, description: `Cutover e2e ${version}`, keywords: ['e2e'] },
    primaryKind: 'plugin',
    visibility: 'public',
  });
  return request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { 'X-Author-Handle': authorHandle },
    multipart: {
      tarball: { name: `${encodeURIComponent(pkgName)}-${version}.tgz`, mimeType: 'application/octet-stream', buffer: tarball },
      meta,
    },
  });
}

async function listEntries(request: APIRequestContext): Promise<MarketplaceEntry[]> {
  const res = await request.get(`${MARKETPLACE}/api/v1/marketplace/packages?scope=platform`);
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  return body.entries ?? [];
}

// case: S-478.4
test('M1-01: exact RegistryInstallRequest enforces downgrade guard, idempotency, expectedPinRevision, and VERSION_YANKED', async () => {
  const publisher = await createRegistryIdentity();
  const authorHandle = authorHandleForNamespace(publisher.namespaceId);
  const pubReq = await actorContext(publisher);
  const adminReq = await adminBearerContext();
  const pkgName = uniquePkg('cutover');
  const identity = testManifestIdentity(pkgName);

  try {
    expect((await publishVersion(pubReq, pkgName, '1.0.0', authorHandle)).status()).toBe(201);
    expect((await publishVersion(pubReq, pkgName, '1.1.0', authorHandle)).status()).toBe(201);

    const installV1 = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform', expectedPinRevision: 'absent' },
    });
    expect(installV1.status(), await installV1.text()).toBe(201);
    const pinV1 = (await installV1.json()).installed[0].pinRevision as string;
    expect(pinV1).toMatch(/^[a-f0-9]{64}$/);

    // Idempotent same-version reinstall preserves pinRevision.
    const reinstallV1 = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform', expectedPinRevision: pinV1 },
    });
    expect(reinstallV1.status(), await reinstallV1.text()).toBe(201);
    expect((await reinstallV1.json()).installed[0].pinRevision).toBe(pinV1);

    // Upgrade to 1.1.0 using expectedPinRevision.
    const upgradeV11 = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.1.0`, scope: 'platform', expectedPinRevision: pinV1 },
    });
    expect(upgradeV11.status(), await upgradeV11.text()).toBe(201);

    // Stale expectedPinRevision returns 409 KB_CONFLICT.
    const stale = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform', allowDowngrade: true, expectedPinRevision: pinV1 },
    });
    expect(stale.status(), await stale.text()).toBe(409);
    expect((await stale.json()).error.code).toBe('KB_CONFLICT');

    // Downgrade without allowDowngrade returns 409 DOWNGRADE_NOT_ALLOWED.
    const denyDown = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform' },
    });
    expect(denyDown.status(), await denyDown.text()).toBe(409);
    expect((await denyDown.json()).error.code).toBe('DOWNGRADE_NOT_ALLOWED');

    // Downgrade with allowDowngrade succeeds.
    const allowDown = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform', allowDowngrade: true },
    });
    expect(allowDown.status(), await allowDown.text()).toBe(201);

    // Yank 1.0.0 and confirm VERSION_YANKED is blocked even with replaceLink + allowDowngrade.
    const yankRes = await pubReq.post(
      `${REGISTRY}/api/v1/packages/${authorHandle}/${encodeURIComponent(pkgName)}/1.0.0/yank`,
      { data: { reason: 'cutover-e2e' } },
    );
    expect([200, 204], await yankRes.text()).toContain(yankRes.status());

    const blockedYank = await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/registry/install`, {
      data: { spec: `${identity}@1.0.0`, scope: 'platform', replaceLink: true, allowDowngrade: true },
    });
    expect(blockedYank.status(), await blockedYank.text()).toBe(403);
    expect((await blockedYank.json()).error.code).toBe('VERSION_YANKED');
  } finally {
    if ((await listEntries(adminReq)).some((entry) => entry.id === identity)) {
      await adminReq.post(`${MARKETPLACE}/api/v1/marketplace/packages/uninstall`, {
        data: { packageIds: [identity], scope: 'platform' },
      });
    }
    await pubReq.dispose();
    await adminReq.dispose();
  }
});
