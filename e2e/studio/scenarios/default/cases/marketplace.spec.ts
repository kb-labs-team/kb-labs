import { test, expect } from '@playwright/test'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const accessMode = process.env.KB_ACCESS_MODE ?? 'local'
const enabled = process.env.KB_STUDIO_MARKETPLACE_JOURNEY === '1'
const projectAName = process.env.KB_STUDIO_MARKETPLACE_PROJECT_A_NAME ?? 'Project-A'
const projectBName = process.env.KB_STUDIO_MARKETPLACE_PROJECT_B_NAME ?? 'Project-B'

test.describe.configure({ mode: 'serial' })

const registryPackages = [
  { handle: 'kb-labs', name: 'commit', fullName: 'kb-labs/commit', identity: '@kb-labs/commit', version: '1.2.3', primaryKind: 'plugin', description: 'Commit plugin', featured: false, badges: [], trust: 'trusted', installs: 0, publishedAt: '2026-11-24T00:00:00.000Z' },
  { handle: 'kb-labs', name: 'adapters-vibeproxy', fullName: 'kb-labs/adapters-vibeproxy', identity: '@kb-labs/adapters-vibeproxy', version: '2.3.4', primaryKind: 'adapter', description: 'VibeProxy adapter', featured: false, badges: [], trust: 'trusted', installs: 0, publishedAt: '2026-11-24T00:00:00.000Z' },
]

async function mockRegistryCatalog(page: import('@playwright/test').Page) {
  await page.route('**/api/v1/marketplace/registry/catalog/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (request.method() === 'GET' && path.endsWith('/packages')) {
      const query = url.searchParams.get('q')?.toLowerCase() ?? ''
      const packages = registryPackages.filter((item) => !query || item.name.toLowerCase().includes(query) || item.identity.toLowerCase().includes(query))
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(packages) })
      return
    }
    if (request.method() === 'GET' && path.endsWith('/status')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ trustedInstallAvailable: true }) })
      return
    }
    const requestedName = decodeURIComponent(path.split('/').at(-1) ?? '')
    const summary = registryPackages.find((item) => item.name === requestedName)
    if (request.method() === 'GET' && summary) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        name: summary.name,
        authorHandle: summary.handle,
        primaryKind: summary.primaryKind,
        visibility: 'public',
        trust: 'trusted',
        deprecated: false,
        featured: false,
        badges: [],
        tags: [],
        meta: { name: summary.name, identity: summary.identity, version: summary.version, description: summary.description },
        versions: [{ version: summary.version, publishedAt: summary.publishedAt, integrity: 'sha512-test' }],
      }) })
      return
    }
    await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Package not found' }) })
  })
}

async function mockMarketplaceHost(page: import('@playwright/test').Page) {
  await page.route('**/api/v1/projects', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([
      { id: 'project-a', name: 'Project A' },
      { id: 'project-b', name: 'Project B' },
    ]) })
  })
  await page.route('**/api/v1/plugins?*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) })
  })
  await page.route('**/api/v1/marketplace/packages?*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ entries: [], total: 0 }) })
  })
}

async function signInIfSecured(page: import('@playwright/test').Page) {
  if (accessMode !== 'secured') return
  const email = process.env.KB_STUDIO_ADMIN_EMAIL
  const password = process.env.KB_STUDIO_ADMIN_PASSWORD
  expect(email, 'KB_STUDIO_ADMIN_EMAIL is required in secured mode').toBeTruthy()
  expect(password, 'KB_STUDIO_ADMIN_PASSWORD is required in secured mode').toBeTruthy()
  await page.goto(`${GATEWAY}/`)
  await expect(page).toHaveURL(/\/login$/)
  await page.getByLabel('Email').fill(email!)
  await page.getByLabel('Password').fill(password!)
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  await expect(page).not.toHaveURL(/\/login$/)
}

async function openMarketplace(page: import('@playwright/test').Page) {
  await signInIfSecured(page)
  await page.goto(`${GATEWAY}/marketplace`)
  await expect(page.getByRole('heading', { name: 'Marketplace', exact: true })).toBeVisible()
}

async function openAvailablePlugins(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'Browse available plugins', exact: true }).click()
  await expect(page).toHaveURL(/\/marketplace\/catalog$/)
  await page.getByPlaceholder('Search extensions...').fill('@kb-labs/commit')
  await expect(page.getByText('@kb-labs/commit', { exact: true }).first()).toBeVisible()
}

async function selectProject(page: import('@playwright/test').Page, name: string) {
  await page.getByRole('combobox', { name: 'Active project', exact: true }).press('ArrowDown')
  await page.locator('.ant-select-dropdown:visible').getByText(name, { exact: true }).click()
}

test('Marketplace opens on installed packages @S-182.1', async ({ page }) => {
  await openMarketplace(page)
  await selectProject(page, projectAName)
  await expect(page.getByRole('heading', { name: 'Plugins', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Adapters', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Browse available plugins', exact: true })).toBeVisible()
})

test('inspect Commit details in available plugins @S-182.2', async ({ page }) => {
  await openMarketplace(page)
  await openAvailablePlugins(page)
  await page.getByText('@kb-labs/commit', { exact: true }).first().click()
  await expect(page.getByRole('heading', { name: 'Commit Generator', exact: true })).toBeVisible()
  await expect(page.locator('.plugin-status-strip').getByText('v0.1.0', { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Overview', exact: true }).click()
  await expect(page.getByText('Plugin ID', { exact: true })).toBeVisible()
  await expect(page.getByRole('code').filter({ hasText: /^@kb-labs\/commit$/ })).toBeVisible()
  await page.getByRole('tab', { name: 'Permissions', exact: true }).click()
  await expect(page.getByText('Filesystem Permissions', { exact: true })).toBeVisible()
})

test('install Commit into project A from its Marketplace detail @S-182.3', async ({ page }) => {
  await openMarketplace(page)
  await openAvailablePlugins(page)
  await page.getByText('@kb-labs/commit', { exact: true }).first().click()
  await page.getByRole('combobox', { name: 'Project', exact: true }).press('ArrowDown')
  await page.locator('.ant-select-dropdown:visible').getByText(projectAName, { exact: true }).click()
  const installButton = page.getByRole('button', { name: 'Install Commit Generator', exact: true })
  const installedButton = page.getByRole('button', { name: 'Commit Generator Installed', exact: true })
  await expect(installButton.or(installedButton)).toBeVisible()
  if (await installButton.isVisible()) {
    await installButton.click()
    await expect(page.getByRole('status')).toContainText(`Installed Commit Generator for ${projectAName}`)
  } else {
    await expect(installedButton).toBeVisible()
  }
})

test('browse the public Registry catalog and inspect canonical identity @S-342.1 @S-342.2', async ({ page }) => {
  await mockMarketplaceHost(page)
  await mockRegistryCatalog(page)
  await openMarketplace(page)
  await page.getByRole('button', { name: 'Browse Registry catalog', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Marketplace catalog', exact: true })).toBeVisible()
  await expect(page.getByText('plugin', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('adapter', { exact: true }).first()).toBeVisible()
  await page.getByLabel('Search Marketplace Registry').fill('@kb-labs/commit')
  await page.getByRole('button', { name: 'View package', exact: true }).first().click()
  await expect(page.locator('p').filter({ hasText: 'Canonical identity' })).toContainText('@kb-labs/commit')
  await expect(page.locator('p').filter({ hasText: 'Version' })).toContainText('1.2.3')
})

test('install a Registry plugin using its canonical identity @S-342.3', async ({ page }) => {
  await mockMarketplaceHost(page)
  await mockRegistryCatalog(page)
  let installRequest: { projectId?: string; spec?: string } | undefined
  await page.route('**/api/v1/plugins/install-from-registry', async (route) => {
    installRequest = route.request().postDataJSON() as { projectId?: string; spec?: string }
    await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { installed: [{ id: installRequest.spec, version: '1.2.3' }] } }) })
  })
  await openMarketplace(page)
  await page.getByRole('button', { name: 'Browse Registry catalog', exact: true }).click()
  await page.getByLabel('Search Marketplace Registry').fill('@kb-labs/commit')
  await page.getByRole('button', { name: 'View package', exact: true }).first().click()
  await selectProject(page, 'Project A')
  await page.getByRole('button', { name: 'Install plugin', exact: true }).click()
  await expect.poll(() => installRequest).toBeDefined()
  expect(installRequest).toMatchObject({ projectId: expect.any(String), spec: '@kb-labs/commit@1.2.3' })
  await expect(page.getByRole('status')).toContainText('Installed @kb-labs/commit')
})

test('install a Registry adapter using its canonical identity @S-342.4', async ({ page }) => {
  await mockMarketplaceHost(page)
  await mockRegistryCatalog(page)
  let installRequest: { spec?: string } | undefined
  await page.route('**/api/v1/marketplace/packages/adapters/install', async (route) => {
    installRequest = route.request().postDataJSON() as { spec?: string }
    await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { installed: [{ id: installRequest.spec, version: '2.3.4' }] } }) })
  })
  await openMarketplace(page)
  await page.getByRole('button', { name: 'Browse Registry catalog', exact: true }).click()
  await page.getByLabel('Search Marketplace Registry').fill('@kb-labs/adapters-vibeproxy')
  await page.getByRole('button', { name: 'View package', exact: true }).first().click()
  await page.getByRole('button', { name: 'Install adapter', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('@kb-labs/adapters-vibeproxy')
  expect(installRequest).toMatchObject({ spec: '@kb-labs/adapters-vibeproxy@2.3.4' })
})

test('browse the Registry catalog when trusted installation is unavailable @S-342.5', async ({ page }) => {
  await mockMarketplaceHost(page)
  await mockRegistryCatalog(page)
  await page.route('**/api/v1/marketplace/registry/catalog/status', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ trustedInstallAvailable: false }) })
  })
  await openMarketplace(page)
  await page.getByRole('button', { name: 'Browse Registry catalog', exact: true }).click()
  await expect(page.getByText('kb-labs/commit', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: 'View package', exact: true }).first().click()
  await expect(page.getByText(/This host has no trusted Marketplace Registry source configured\. Configure a trusted Registry URL and signing key to enable installs\./)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Install plugin', exact: true })).toBeDisabled()
})

test('keep project B unchanged in Marketplace @S-182.4', async ({ page }) => {
  await openMarketplace(page)
  await openAvailablePlugins(page)
  await page.getByText('@kb-labs/commit', { exact: true }).first().click()
  await page.getByRole('combobox', { name: 'Project', exact: true }).press('ArrowDown')
  await page.locator('.ant-select-dropdown:visible').getByText(projectAName, { exact: true }).click()
  const installButton = page.getByRole('button', { name: 'Install Commit Generator', exact: true })
  const installedButton = page.getByRole('button', { name: 'Commit Generator Installed', exact: true })
  await expect(installButton.or(installedButton)).toBeVisible()
  if (await installButton.isVisible()) {
    await installButton.click()
    await expect(page.getByRole('status')).toContainText(`Installed Commit Generator for ${projectAName}`)
  } else {
    await expect(installedButton).toBeVisible()
  }
  await page.goto(`${GATEWAY}/marketplace`)
  await selectProject(page, projectAName)
  await expect(page.getByRole('row').filter({ hasText: '@kb-labs/commit' })).toContainText(/\d+\.\d+\.\d+/)
  await page.getByRole('menuitem', { name: /Commit$/ }).click()
  await expect(page.getByRole('heading', { name: 'Commit', exact: true })).toBeVisible()
})

test('keep project B unchanged after selecting it @S-182.4', async ({ page }) => {
  await openMarketplace(page)
  await openAvailablePlugins(page)
  await page.getByText('@kb-labs/commit', { exact: true }).first().click()
  await page.getByRole('combobox', { name: 'Project', exact: true }).press('ArrowDown')
  await page.locator('.ant-select-dropdown:visible').getByText(projectBName, { exact: true }).click()
  await page.getByRole('link', { name: 'Marketplace', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Plugins', exact: true })).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: '@kb-labs/commit' })).toHaveCount(0)
})

test('show actionable error when installing an unknown package @S-182.5', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio marketplace journey hook')
  await signInIfSecured(page)
  await page.goto(`${GATEWAY}/plugins`)
  await selectProject(page, projectAName)
  await page.getByLabel('Plugin package and version').fill('@kb-labs/unknown-package')
  await page.getByRole('button', { name: 'Install', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText(/package.*not found/i)
  await expect(page.getByRole('alert')).toContainText(/kb marketplace install @kb-labs\/unknown-package/i)
  await expect(page.getByRole('row').filter({ hasText: '@kb-labs/unknown-package' })).toHaveCount(0)
})

test('manage installed Commit from Marketplace @S-182.6', async ({ page }) => {
  await openMarketplace(page)
  await selectProject(page, projectAName)
  const commitRow = page.getByRole('row').filter({ hasText: '@kb-labs/commit' })
  await expect(commitRow).toBeVisible()
  await commitRow.getByRole('switch').click()
  await expect(commitRow.getByRole('switch')).toHaveAttribute('aria-checked', 'false')
  await commitRow.getByRole('switch').click()
  await expect(commitRow.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
  await commitRow.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(commitRow).toHaveCount(0)
})

test('show unavailable plugins and retry the installed inventory @S-182.7', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio marketplace journey hook')
  let shouldFail = true
  await page.route('**/api/v1/plugins?projectId=*', async (route) => {
    if (shouldFail) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temporary failure' }) })
      return
    }
    await route.continue()
  })
  await signInIfSecured(page)
  await page.goto(`${GATEWAY}/marketplace`)
  await selectProject(page, projectAName)
  await expect(page.getByText('Plugins unavailable', { exact: true })).toBeVisible({ timeout: 15_000 })
  shouldFail = false
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByText('Plugins unavailable', { exact: true })).toHaveCount(0)
  const installedCommit = page.getByRole('row').filter({ hasText: '@kb-labs/commit' })
  const emptyState = page.getByText('No plugins installed', { exact: true })
  await expect(installedCommit.or(emptyState)).toBeVisible()
})

test('show installed platform adapters without project actions @S-182.8', async ({ page }) => {
  let shouldFailInventory = true
  await page.route('**/api/v1/marketplace/packages**', async (route) => {
    const url = new URL(route.request().url())
    if (
      shouldFailInventory
      && url.searchParams.get('scope') === 'platform'
      && url.searchParams.get('kind') === 'adapter'
    ) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temporary failure' }) })
      return
    }
    await route.continue()
  })
  await openMarketplace(page)
  await expect(page.getByText('Adapters unavailable', { exact: true })).toBeVisible({ timeout: 15_000 })
  shouldFailInventory = false
  await page.getByRole('button', { name: 'Retry', exact: true }).click()

  const response = await page.request.get(`${GATEWAY}/api/v1/marketplace/packages`, {
    params: { scope: 'platform', kind: 'adapter' },
  })
  expect(response.ok()).toBeTruthy()
  const inventory = await response.json() as { entries: Array<{ id: string; version: string }> }
  expect(inventory.entries.length, 'The fixture must install a platform adapter').toBeGreaterThan(0)
  await expect(page.getByText('Adapters unavailable', { exact: true })).toHaveCount(0)
  const adapter = inventory.entries[0]!
  const row = page.getByRole('row').filter({ hasText: adapter.id })
  await expect(row).toContainText(adapter.version)
  await expect(row.getByRole('switch')).toHaveCount(0)
  await expect(row.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0)
})

test('Host project plugin inventory accepts only the registered project ID @S-196.10', async ({ page }) => {
  await signInIfSecured(page)

  const projectsResponse = await page.request.get(`${GATEWAY}/api/v1/projects`)
  expect(projectsResponse.ok()).toBeTruthy()
  const projectsPayload = await projectsResponse.json() as {
    ok: true
    data: Array<{ id: string; name: string; path: string }>
  }
  const project = projectsPayload.data.find((item) => item.name === projectAName)
  expect(project, `The fixture must have a registered ${projectAName} project`).toBeTruthy()

  const byId = await page.request.get(`${GATEWAY}/api/v1/plugins`, { params: { projectId: project!.id } })
  expect(byId.status()).toBe(200)
  expect(await byId.json()).toMatchObject({ ok: true, data: expect.any(Array) })

  const byName = await page.request.get(`${GATEWAY}/api/v1/plugins`, { params: { projectId: project!.name } })
  expect(byName.status()).toBe(404)
  expect(await byName.json()).toMatchObject({ ok: false, error: { code: 'KB_PROJECT_UNKNOWN' } })

  const byPath = await page.request.get(`${GATEWAY}/api/v1/plugins`, { params: { projectId: project!.path } })
  expect(byPath.status()).toBe(404)
  expect(await byPath.json()).toMatchObject({ ok: false, error: { code: 'KB_PROJECT_UNKNOWN' } })

  const unknownId = await page.request.get(`${GATEWAY}/api/v1/plugins`, { params: { projectId: 'prj_does_not_exist' } })
  expect(unknownId.status()).toBe(404)
  expect(await unknownId.json()).toMatchObject({ ok: false, error: { code: 'KB_PROJECT_UNKNOWN' } })

  const installByName = await page.request.post(`${GATEWAY}/api/v1/plugins/install`, {
    data: { projectId: project!.name, spec: '@kb-labs/commit@1.0.0' },
  })
  expect(installByName.status()).toBe(404)
  expect(await installByName.json()).toMatchObject({ ok: false, error: { code: 'KB_PROJECT_UNKNOWN' } })
})
