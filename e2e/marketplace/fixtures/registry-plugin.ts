import { request as playwrightRequest, expect, type APIRequestContext } from '@playwright/test'
import { MARKETPLACE, REGISTRY } from '@kb-labs/e2e-shared/urls.js'
import { createRegistryIdentity } from '@kb-labs/e2e-marketplace-registry/fixtures/identity.js'
import { createTestTarball, testManifestIdentity } from '@kb-labs/e2e-marketplace-registry/fixtures/create-test-tarball.js'

// Shared helper for Marketplace E2E suites that install signed plugin entities
// through the configured Marketplace Registry instead of falling back to npm.
// Each actor gets an isolated request context with only its machine bearer token
// so the secured journey's admin cookie cannot override actor authorization.

export const REG_HANDLE = 'e2e-mi-author'
export const TEST_VERSION = '1.0.0'

export type RegistryActor = Awaited<ReturnType<typeof createRegistryIdentity>>
export type MarketplaceEntry = {
  id?: string
  name?: string
  spec?: string
  version?: string
  source?: string
  marketplaceSource?: string
  enabled?: boolean
}

export async function actorContext(actor: RegistryActor): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { Authorization: `Bearer ${actor.accessToken}` },
  })
}

export function uniquePkg(prefix: string): string {
  return `@e2e/${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

export function findExact(packages: MarketplaceEntry[], identity: string): MarketplaceEntry | undefined {
  return packages.find(p => p.id === identity || p.spec === identity || p.name === identity)
}

export function expectMarketplaceConfigured(status: number): void {
  expect(status, 'marketplace registry must be configured for the install journey').not.toBe(503)
  expect(status, 'marketplace registry request must not fail internally').not.toBe(500)
}

export async function publishPluginToRegistry(
  request: APIRequestContext,
  pkgName: string,
  version = TEST_VERSION,
  visibility: 'public' | 'private' = 'public',
  description = 'Marketplace E2E signed plugin fixture',
): Promise<void> {
  // Marketplace installation requires a real KB entity manifest, not only an npm package.
  const tarball = createTestTarball(
    { name: pkgName, version, description },
    { manifest: true },
  )
  const meta = JSON.stringify({
    meta: {
      name: pkgName,
      identity: testManifestIdentity(pkgName),
      version,
      description,
      keywords: ['e2e'],
    },
    primaryKind: 'plugin',
    visibility,
  })
  const response = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { 'X-Author-Handle': REG_HANDLE },
    multipart: {
      tarball: {
        name: `${encodeURIComponent(pkgName)}-${version}.tgz`,
        mimeType: 'application/octet-stream',
        buffer: tarball,
      },
      meta,
    },
  })
  expect(response.status(), await response.text()).toBe(201)
}

export async function listPackages(request: APIRequestContext): Promise<MarketplaceEntry[]> {
  const response = await request.get(`${MARKETPLACE}/api/v1/marketplace/packages`)
  expect(response.status(), await response.text()).toBe(200)
  const body = await response.json()
  return body.entries ?? body.data?.entries ?? body.packages ?? []
}

export async function installPluginFromRegistry(
  request: APIRequestContext,
  identity: string,
  version = TEST_VERSION,
): Promise<void> {
  const install = await request.post(`${MARKETPLACE}/api/v1/marketplace/packages/install`, {
    data: { specs: [identity] },
    timeout: 60_000,
  })
  expectMarketplaceConfigured(install.status())
  expect(install.status(), await install.text()).toBe(201)
  const result = await install.json()
  expect(result.installed).toHaveLength(1)
  expect(result.installed[0]).toMatchObject({
    spec: identity,
    id: identity,
    version,
    source: 'registry',
    scope: 'platform',
    signatureStatus: 'unsigned',
  })
}

export async function uninstallPlugin(request: APIRequestContext, identity: string): Promise<void> {
  const response = await request.post(`${MARKETPLACE}/api/v1/marketplace/packages/uninstall`, {
    data: { packageIds: [identity] },
  })
  expect([200, 204], await response.text()).toContain(response.status())
  expect(findExact(await listPackages(request), identity)).toBeUndefined()
}

export interface PublishedRegistryPluginContext {
  publisherRequest: APIRequestContext
  consumerRequest: APIRequestContext
  pkgName: string
  identity: string
  version: string
}

export async function withPublishedRegistryPlugin(
  prefix: string,
  fn: (ctx: PublishedRegistryPluginContext) => Promise<void>,
): Promise<void> {
  const publisher = await createRegistryIdentity()
  const consumer = await createRegistryIdentity()
  expect(consumer.namespaceId).not.toBe(publisher.namespaceId)
  const publisherRequest = await actorContext(publisher)
  const consumerRequest = await actorContext(consumer)
  const pkgName = uniquePkg(prefix)
  const identity = testManifestIdentity(pkgName)

  try {
    await publishPluginToRegistry(publisherRequest, pkgName, TEST_VERSION, 'public')
    expect(findExact(await listPackages(consumerRequest), identity)).toBeUndefined()
    await fn({ publisherRequest, consumerRequest, pkgName, identity, version: TEST_VERSION })
  } finally {
    if (findExact(await listPackages(consumerRequest), identity)) {
      await uninstallPlugin(consumerRequest, identity)
    }
    await publisherRequest.dispose()
    await consumerRequest.dispose()
  }
}
