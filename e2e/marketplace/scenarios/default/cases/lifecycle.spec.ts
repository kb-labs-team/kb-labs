import { test, expect } from '@playwright/test'
import { MARKETPLACE } from '@kb-labs/e2e-shared/urls.js'
import {
  findExact,
  installPluginFromRegistry,
  listPackages,
  withPublishedRegistryPlugin,
} from '../../../fixtures/registry-plugin.js'

// Marketplace package lifecycle: install → disable → enable → update → uninstall
// All mutating operations use the body-based API (not URL-encoded package IDs)
// because plugin IDs contain `@` and `/` that break URL-path routing.
//
// Each test publishes a fresh signed plugin entity to Marketplace Registry
// (matching S-268.27 / PR #910: plugins resolve through Registry, never falling
// back to bare npm) and cleans up its installed entry in `finally` so retries
// and default bootstrap packages remain isolated.

// ML-01: install package → appears in listing
test('ML-01: install package → appears in GET /packages', async () => {
  await withPublishedRegistryPlugin('e2e-ml-01', async ({ consumerRequest, identity, version }) => {
    await installPluginFromRegistry(consumerRequest, identity, version)

    const packages = await listPackages(consumerRequest)
    expect(findExact(packages, identity)).toMatchObject({
      id: identity,
      version,
      source: 'marketplace',
      marketplaceSource: 'registry',
    })
  })
})

// ML-02: disable package → listing reflects disabled state
test('ML-02: disable package → disabled flag set in listing', async () => {
  await withPublishedRegistryPlugin('e2e-ml-02', async ({ consumerRequest, identity, version }) => {
    await installPluginFromRegistry(consumerRequest, identity, version)

    const disable = await consumerRequest.post(`${MARKETPLACE}/api/v1/marketplace/packages/disable`, {
      data: { packageId: identity },
    })
    expect(disable.status(), 'marketplace disable capability is missing').not.toBe(404)
    expect(disable.status(), await disable.text()).toBe(200)
    const disableBody = await disable.json()
    const disableData = disableBody.data ?? disableBody
    expect(disableData.enabled).toBe(false)

    // Verify listing shows the exact package as disabled
    const pkg = findExact(await listPackages(consumerRequest), identity)
    expect(pkg).toBeTruthy()
    if (pkg && 'enabled' in pkg) {
      expect(pkg.enabled).toBe(false)
    }
  })
})

// ML-03: enable previously disabled package → enabled flag restored
test('ML-03: enable package → enabled flag restored in listing', async () => {
  await withPublishedRegistryPlugin('e2e-ml-03', async ({ consumerRequest, identity, version }) => {
    await installPluginFromRegistry(consumerRequest, identity, version)

    const disable = await consumerRequest.post(`${MARKETPLACE}/api/v1/marketplace/packages/disable`, {
      data: { packageId: identity },
    })
    expect(disable.status(), await disable.text()).toBe(200)

    const enable = await consumerRequest.post(`${MARKETPLACE}/api/v1/marketplace/packages/enable`, {
      data: { packageId: identity },
    })
    expect(enable.status(), 'marketplace enable capability is missing').not.toBe(404)
    expect(enable.status(), await enable.text()).toBe(200)
    const enableBody = await enable.json()
    const enableData = enableBody.data ?? enableBody
    expect(enableData.enabled).toBe(true)

    const pkg = findExact(await listPackages(consumerRequest), identity)
    expect(pkg).toBeTruthy()
    if (pkg && 'enabled' in pkg) {
      expect(pkg.enabled).toBe(true)
    }
  })
})

// case: S-220.7 — HTTP boundary of the installed same-version update.
test('ML-04: update to the installed version is refused with a typed diagnostic', async () => {
  await withPublishedRegistryPlugin('e2e-ml-04', async ({ consumerRequest, identity, version }) => {
    await installPluginFromRegistry(consumerRequest, identity, version)

    const update = await consumerRequest.post(`${MARKETPLACE}/api/v1/marketplace/packages/update`, {
      data: { packageIds: [identity] },
    })
    expect(update.status(), await update.text()).toBe(409)
    const result = await update.json()
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_VERSION_NOT_HIGHER',
        correlationId: expect.any(String),
        details: { installedVersion: version, requestedVersion: version },
      },
    })
    expect(result.error.details.requestedVersion).toBe(result.error.details.installedVersion)
  })
})

// ML-05: uninstall package → no longer in listing
test('ML-05: uninstall package → gone from GET /packages', async () => {
  await withPublishedRegistryPlugin('e2e-ml-05', async ({ consumerRequest, identity, version }) => {
    await installPluginFromRegistry(consumerRequest, identity, version)

    const uninstall = await consumerRequest.post(`${MARKETPLACE}/api/v1/marketplace/packages/uninstall`, {
      data: { packageIds: [identity] },
    })
    expect(uninstall.status(), 'marketplace uninstall capability is missing').not.toBe(404)
    expect([200, 204], await uninstall.text()).toContain(uninstall.status())

    // Give it a moment, then verify the exact package is gone
    await new Promise(resolve => setTimeout(resolve, 500))
    const packages = await listPackages(consumerRequest)
    // Use exact match — pre-installed packages like '@kb-labs/commit' must not cause false positives
    expect(findExact(packages, identity)).toBeUndefined()
  })
})
