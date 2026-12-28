import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { request as playwrightRequest, test, expect, type APIRequestContext } from '@playwright/test'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { GATEWAY, REGISTRY, REST } from '@kb-labs/e2e-shared/urls.js'
import { csrfHeadersFromContext, loginAdmin } from '@kb-labs/e2e-shared/auth.js'
import { createRegistryIdentity } from '@kb-labs/e2e-marketplace-registry/fixtures/identity.js'
import { createTestAdapterTarball } from '@kb-labs/e2e-marketplace-registry/fixtures/create-test-tarball.js'

const REGISTRY_HANDLE = 'e2e-mi-author'
const WORKSPACE_ROOT = resolve(process.cwd(), '../..')
const PLATFORM_SCOPE = '/api/v1/marketplace/packages?scope=platform'
const runFile = promisify(execFile)

type RegistryActor = Awaited<ReturnType<typeof createRegistryIdentity>>
type MarketplaceEntry = {
  id: string
  version: string
  scope: string
  source: string
  marketplaceSource?: string
  signatureStatus?: string
  resolvedPath?: string
  integrity?: string
}

function makeAdapterTarball(packageName: string, version: string, manifestId: string): Buffer {
  return createTestAdapterTarball({ name: packageName, version, description: 'S-338 Registry adapter E2E' }, {
    schema: 'kb.adapter/1',
    manifestVersion: '1.0.0',
    id: manifestId,
    name: `S-338 adapter ${version}`,
    version,
    type: 'core',
    implements: 'ITestAdapter',
    networkRequired: false,
  })
}

async function publishAdapter(
  publisher: APIRequestContext,
  actor: RegistryActor,
  packageName: string,
  canonicalIdentity: string,
  version: string,
  manifestId = canonicalIdentity,
): Promise<void> {
  const tarball = makeAdapterTarball(packageName, version, manifestId)
  const response = await publisher.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { Authorization: `Bearer ${actor.accessToken}`, 'X-Author-Handle': REGISTRY_HANDLE },
    multipart: {
      tarball: {
        name: `${packageName}-${version}.tgz`,
        mimeType: 'application/octet-stream',
        buffer: tarball,
      },
      meta: JSON.stringify({
        meta: {
          name: packageName,
          identity: canonicalIdentity,
          version,
          description: 'S-338 Registry adapter E2E',
          keywords: ['adapter', 's-335'],
        },
        primaryKind: 'adapter',
        visibility: 'public',
      }),
    },
    timeout: 30_000,
  })
  expect(response.status(), await response.text()).toBe(201)
}

async function platformEntries(admin: APIRequestContext): Promise<MarketplaceEntry[]> {
  const response = await admin.get(`${GATEWAY}${PLATFORM_SCOPE}`)
  expect(response.status(), await response.text()).toBe(200)
  return (await response.json()).entries ?? []
}

async function projectEntries(admin: APIRequestContext, projectRoot: string): Promise<MarketplaceEntry[]> {
  const query = new URLSearchParams({ scope: 'project', projectRoot })
  const response = await admin.get(`${GATEWAY}/api/v1/marketplace/packages?${query}`)
  expect(response.status(), await response.text()).toBe(200)
  return (await response.json()).entries ?? []
}

async function createProjectRoot(path: string): Promise<void> {
  if (process.env.COMPOSE_PROJECT_NAME) {
    await runFile('docker', ['compose', 'exec', '-T', 'platform', 'mkdir', '-p', path], { cwd: WORKSPACE_ROOT })
  } else {
    await mkdir(path, { recursive: true })
  }
}

async function removeProjectRoot(path: string): Promise<void> {
  if (process.env.COMPOSE_PROJECT_NAME) {
    await runFile('docker', ['compose', 'exec', '-T', 'platform', 'rm', '-rf', '--', path], { cwd: WORKSPACE_ROOT })
  } else {
    await rm(path, { recursive: true, force: true })
  }
}

async function platformConfig(admin: APIRequestContext) {
  const response = await admin.get(`${REST}/platform/config`)
  expect(response.status(), await response.text()).toBe(200)
  const body = await response.json()
  return { adapters: body.data.adapters, adapterOptions: body.data.adapterOptions }
}

test('MI-05 @S-338.1 @S-338.2 @S-338.3 @S-338.7 @S-338.8: install an exact signed Registry adapter and preserve it on identity mismatch', async () => {
  test.setTimeout(180_000)
  const publisherActor = await createRegistryIdentity()
  const publisher = await playwrightRequest.newContext()
  const admin = await playwrightRequest.newContext()

  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const packageName = `e2e-adapter-${suffix}`
  const canonicalIdentity = `@kb-labs/adapters-e2e-${suffix}`
  const goodVersion = '1.0.0'
  const badVersion = '1.1.0'
  const projectRoot = `/tmp/kb-s335-project-${suffix}`

  try {
    await loginAdmin(admin)
    const adminCsrfHeaders = await csrfHeadersFromContext(admin)
    await createProjectRoot(projectRoot)
    await publishAdapter(publisher, publisherActor, packageName, canonicalIdentity, goodVersion)
    await publishAdapter(publisher, publisherActor, packageName, canonicalIdentity, badVersion, '@kb-labs/adapters-wrong-e2e-id')

    const catalogUrl = `${GATEWAY}/api/v1/marketplace/registry/catalog/packages`
    const listingResponse = await admin.get(`${catalogUrl}?q=${encodeURIComponent(packageName)}`)
    expect(listingResponse.status(), await listingResponse.text()).toBe(200)
    const listing = await listingResponse.json() as Array<{ handle: string; name: string; version: string; primaryKind: string }>
    expect(listing).toContainEqual(expect.objectContaining({
      handle: REGISTRY_HANDLE,
      name: packageName,
      version: badVersion,
      primaryKind: 'adapter',
    }))

    const detailResponse = await admin.get(`${catalogUrl}/${REGISTRY_HANDLE}/${encodeURIComponent(packageName)}`)
    expect(detailResponse.status(), await detailResponse.text()).toBe(200)
    const detail = await detailResponse.json()
    expect(detail.meta).toMatchObject({ name: packageName, identity: canonicalIdentity, version: badVersion })
    expect(detail.versions).toEqual(expect.arrayContaining([
      expect.objectContaining({ version: goodVersion, primaryKind: 'adapter', meta: expect.objectContaining({ identity: canonicalIdentity }) }),
      expect.objectContaining({ version: badVersion, primaryKind: 'adapter', meta: expect.objectContaining({ identity: canonicalIdentity }) }),
    ]))

    const configBefore = await platformConfig(admin)
    expect((await platformEntries(admin)).some(entry => entry.id === canonicalIdentity)).toBe(false)
    expect((await projectEntries(admin, projectRoot)).some(entry => entry.id === canonicalIdentity)).toBe(false)

    const installed = await admin.post(`${GATEWAY}/api/v1/marketplace/packages/adapters/install`, {
      headers: adminCsrfHeaders,
      data: { spec: `${canonicalIdentity}@${goodVersion}` },
      timeout: 60_000,
    })
    expect(installed.status(), await installed.text()).toBe(201)
    expect(await installed.json()).toMatchObject({
      ok: true,
      data: {
        scope: 'platform',
        installed: [expect.objectContaining({
          id: canonicalIdentity,
          version: goodVersion,
          primaryKind: 'adapter',
          source: 'registry',
          signatureStatus: 'verified',
        })],
      },
    })

    const installedPlatformEntry = (await platformEntries(admin)).find(entry => entry.id === canonicalIdentity)
    expect(installedPlatformEntry).toMatchObject({
      id: canonicalIdentity,
      version: goodVersion,
      scope: 'platform',
      source: 'marketplace',
      marketplaceSource: 'registry',
      signatureStatus: 'verified',
      resolvedPath: expect.stringContaining(packageName),
      integrity: expect.stringMatching(/^sha256-/),
    })
    expect(await projectEntries(admin, projectRoot)).not.toContainEqual(expect.objectContaining({ id: canonicalIdentity }))
    expect(await platformConfig(admin)).toEqual(configBefore)

    const mismatched = await admin.post(`${GATEWAY}/api/v1/marketplace/packages/adapters/install`, {
      headers: adminCsrfHeaders,
      data: { spec: `${canonicalIdentity}@${badVersion}` },
      timeout: 60_000,
    })
    expect(mismatched.status(), await mismatched.text()).toBe(422)
    expect(await mismatched.json()).toMatchObject({
      ok: false,
      error: { code: 'KB_MARKETPLACE_PACKAGE_INVALID' },
    })
    expect((await platformEntries(admin)).find(entry => entry.id === canonicalIdentity)).toMatchObject({
      version: goodVersion,
      signatureStatus: 'verified',
    })
  } finally {
    const installed = (await platformEntries(admin).catch(() => [])).some(entry => entry.id === canonicalIdentity)
    if (installed) {
      const removed = await admin.post(`${GATEWAY}/api/v1/marketplace/packages/uninstall`, {
        headers: await csrfHeadersFromContext(admin),
        data: { packageIds: [canonicalIdentity], scope: 'platform' },
        timeout: 30_000,
      })
      expect([200, 204], await removed.text()).toContain(removed.status())
    }
    await removeProjectRoot(projectRoot)
    await publisher.dispose()
    await admin.dispose()
  }
})
