import { test, expect } from '@playwright/test'
import { MARKETPLACE } from '@kb-labs/e2e-shared/urls.js'
import {
  findExact,
  installPluginFromRegistry,
  listPackages,
  withPublishedRegistryPlugin,
} from '../../../fixtures/registry-plugin.js'

// Verifies marketplace is functional after kb-create bootstrap
// GET /packages → { entries: [...], total: N }
// POST /packages/install → { specs: [...] } (not { packages: [...] })

test('MKT-01: marketplace lists installed packages', async ({ request }) => {
  const res = await request.get(`${MARKETPLACE}/api/v1/marketplace/packages`)
  expect(res.status()).toBe(200)
  const body = await res.json()
  const packages = body.entries ?? body.packages ?? (Array.isArray(body) ? body : [])
  // Fresh install may have no packages — endpoint must return a valid array
  expect(Array.isArray(packages)).toBe(true)
})

test('MKT-02: marketplace diagnostics — lock file OK, no errors', async ({ request }) => {
  const res = await request.get(`${MARKETPLACE}/api/v1/marketplace/diagnostics`)
  expect(res.status()).toBe(200)
  const body = await res.json()
  expect(body.lockFile?.ok ?? body.ok, JSON.stringify(body)).toBe(true)
  const errors: unknown[] = body.errors ?? []
  expect(errors.length, JSON.stringify(errors)).toBe(0)
})

test('MKT-03: install a test package and verify it appears in listing', async () => {
  await withPublishedRegistryPlugin('e2e-mkt-03', async ({ consumerRequest, identity, version }) => {
    await installPluginFromRegistry(consumerRequest, identity, version)

    // A successful mutation is a commit boundary: the immediately following
    // read must observe it. Retrying here would hide a broken API contract.
    const packages = await listPackages(consumerRequest)
    expect(findExact(packages, identity)).toMatchObject({
      id: identity,
      version,
      source: 'marketplace',
      marketplaceSource: 'registry',
    })
  })
})

test('MKT-04: install entity from remote registry', async () => { test.skip(true, 'not yet implemented') })
test('MKT-05: disable package → commands disappear from CLI', async () => { test.skip(true, 'not yet implemented') })
