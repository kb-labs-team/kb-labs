import { test, expect } from '@playwright/test'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_MARKETPLACE_JOURNEY === '1'
const accessMode = process.env.KB_ACCESS_MODE ?? 'local'
const projectAName = process.env.KB_STUDIO_MARKETPLACE_PROJECT_A_NAME ?? 'Project-A'
const projectBName = process.env.KB_STUDIO_MARKETPLACE_PROJECT_B_NAME ?? 'Project-B'

test.describe.configure({ mode: 'serial' })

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
  test.skip(!enabled, 'Enabled by the installed Studio marketplace journey hook')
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
