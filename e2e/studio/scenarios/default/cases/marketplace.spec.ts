import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { runKbCommand } from '../../../kb-command'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_MARKETPLACE_JOURNEY === '1'
const secured = process.env.KB_ACCESS_MODE === 'secured'
const id = '@kb-labs/commit'
const version = process.env.KB_STUDIO_MARKETPLACE_COMMIT_VERSION ?? ''
const a = process.env.KB_STUDIO_PROJECT_NAME ?? ''
const b = process.env.KB_STUDIO_PROJECT_B_NAME ?? ''

test.beforeEach(() => {
  test.skip(!enabled, 'Run via the installed Marketplace release journey')
  expect(version, 'release journey must publish a signed Commit package').toMatch(/^\d+\.\d+\.\d+/)
  expect(a, 'release journey must register two distinct projects').toBeTruthy()
  expect(b).toBeTruthy()
  expect(b).not.toBe(a)
})

async function openMarketplace(page: Page, role: 'ADMIN' | 'MEMBER' = 'MEMBER') {
  const projectId = process.env.KB_STUDIO_PROJECT_B_ID
  expect(projectId, 'release journey must register project B').toBeTruthy()
  await page.addInitScript(project => {
    if (!localStorage.getItem('kb-studio-active-project')) {
      localStorage.setItem('kb-studio-active-project', project)
    }
  }, projectId!)
  await page.goto(`${gateway}/marketplace`)
  if (secured) {
    const email = process.env[`KB_STUDIO_${role}_EMAIL`]
    const password = process.env[`KB_STUDIO_${role}_PASSWORD`]
    expect(email, `missing ${role} browser login email`).toBeTruthy()
    expect(password, `missing ${role} browser login password`).toBeTruthy()
    await expect(page).toHaveURL(/\/login(?:\?|$)/)
    await page.getByLabel('Email').fill(email!)
    await page.getByLabel('Password').fill(password!)
    await page.getByRole('button', { name: /sign in|log in/i }).click()
    await expect(page).not.toHaveURL(/\/login(?:\?|$)/)
    await page.goto(`${gateway}/marketplace`)
  }
  await expect(page.getByRole('heading', { name: 'Marketplace', exact: true })).toBeVisible()
}

async function selectProject(page: Page, name: string, label = 'Active project') {
  const selector = page.getByRole('combobox', { name: label, exact: true })
  await selector.press('ArrowDown')
  await page.locator('.ant-select-dropdown:visible').getByText(name, { exact: true }).click()
  await expect(page.locator('.ant-select-selection-item').filter({ hasText: name }).first()).toHaveText(name)
}

async function openInstalled(page: Page) {
  await page.getByRole('tab', { name: 'Installed', exact: true }).click()
  return page.getByRole('tabpanel', { name: 'Installed', exact: true })
}

async function discoverCommit(page: Page) {
  await page.getByRole('tab', { name: 'Discover', exact: true }).click()
  const matchingRequest = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname.endsWith('/marketplace/catalog') && url.searchParams.get('q') === 'commit' && response.ok()
  })
  await page.getByPlaceholder('Search marketplace').fill('commit')
  await matchingRequest
  const card = page.getByRole('article').filter({ has: page.getByRole('button', { name: id, exact: true }) })
  await expect(card).toContainText(version)
  return card.getByRole('button', { name: id, exact: true })
}

function commitCliAvailable() {
  const kb = process.env.KB_STUDIO_KB_BIN
  const cwd = process.env.KB_STUDIO_PROJECT_ROOT
  expect(kb, 'release journey must expose its installed kb executable').toBeTruthy()
  expect(cwd, 'release journey must expose project A').toBeTruthy()
  try {
    return /commit commit/i.test(runKbCommand(['commit', '--help'], { cwd, timeout: 15_000 }, kb))
  } catch (error) {
    if (error instanceof Error && 'status' in error && typeof error.status === 'number') return false
    throw error
  }
}

test('discover, install and toggle Commit in a real project @S-182.1 @S-182.2 @S-182.3 @S-182.4 @S-182.5 @S-011.7 @S-011.8', async ({ page }) => {
  await openMarketplace(page)
  const search = page.getByPlaceholder('Search marketplace')
  await search.fill('no-journey-plugin-by-this-name')
  await expect(page.getByText('No packages match your search', { exact: true })).toBeVisible()
  await (await discoverCommit(page)).click()
  await expect(page.getByRole('heading', { name: id, exact: true })).toBeVisible()
  await expect(page.getByText('Package details', { exact: true })).toBeVisible()
  await expect(page.getByText('Package signature is verified during installation from the Registry.', { exact: true })).toBeVisible()
  await expect(page.getByText(`Available version: ${version}`, { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Permissions', exact: true }).click()
  await expect(page.getByText('Declared permissions', { exact: true })).toBeVisible()
  await expect(page.getByText(
    'Permission details are not available from this source before installation.',
    { exact: true },
  )).toBeVisible()

  await selectProject(page, a, 'Project')
  await page.getByRole('button', { name: 'Install Commit', exact: true }).click()
  await expect(page.getByRole('status')).toContainText(`Installed Commit for ${a}`)
  const installed = await openInstalled(page)
  const row = installed.getByRole('row').filter({ hasText: id })
  await expect(row).toContainText(version)
  await expect(row.getByRole('cell', { name: 'Verified', exact: true })).toBeVisible()
  const commitPage = page.getByRole('heading', { name: 'Commit', exact: true })
  await page.goto(`${gateway}/p/commit`)
  await expect(commitPage).toBeVisible()
  await page.goto(`${gateway}/marketplace`)
  await selectProject(page, b)
  await openInstalled(page)
  await expect(installed.getByText('No plugins found', { exact: true })).toBeVisible()
  await expect(row).toHaveCount(0)

  await selectProject(page, a)
  await row.getByRole('switch', { name: `Disable ${id}` }).click()
  await expect(row.getByRole('switch', { name: `Enable ${id}` })).toBeVisible()
  await expect(row).toContainText(version)
  await expect(row.getByRole('cell', { name: 'Verified', exact: true })).toBeVisible()
  await expect.poll(commitCliAvailable).toBe(false)
  await page.goto(`${gateway}/p/commit`)
  await expect(commitPage).toHaveCount(0)

  await page.goto(`${gateway}/marketplace`)
  await openInstalled(page)
  await row.getByRole('switch', { name: `Enable ${id}` }).click()
  await expect(row.getByRole('switch', { name: `Disable ${id}` })).toBeVisible()
  await expect(row.getByRole('cell', { name: 'Verified', exact: true })).toBeVisible()
  await expect.poll(commitCliAvailable).toBe(true)
  await page.goto(`${gateway}/p/commit`)
  await expect(commitPage).toBeVisible()
  await page.goto(`${gateway}/marketplace`)
  await selectProject(page, b)
  await openInstalled(page)
  await expect(installed.getByText('No plugins found', { exact: true })).toBeVisible()
  await expect(row).toHaveCount(0)
})

test('inspect platform adapters with the platform permission @S-182.6', async ({ browser, page }) => {
  await openMarketplace(page, 'ADMIN')
  await page.getByRole('tab', { name: 'Adapters', exact: true }).click()
  const adapters = page.getByRole('tabpanel', { name: 'Adapters', exact: true })
  await expect(adapters.getByRole('heading', { name: 'Installed adapters' })).toBeVisible()
  await expect(adapters.getByText('Adapters and their bindings belong to the platform.', { exact: true })).toBeVisible()
  await expect(adapters.getByRole('listitem').filter({ hasText: /\blogger\b/ }).first()).toBeVisible()
  await expect(adapters.getByText(/project override/i)).toHaveCount(0)
  if (secured) {
    const context = await browser.newContext()
    try {
      const member = await context.newPage()
      await openMarketplace(member)
      await member.getByRole('tab', { name: 'Adapters', exact: true }).click()
      await expect(member.getByText('Adapters unavailable', { exact: true })).toBeVisible()
      await openInstalled(member)
      await expect(member.getByText('No plugins found', { exact: true })).toBeVisible()
    } finally {
      await context.close()
    }
  }
})

test('show an actionable missing-package error @S-182.7', async ({ page }) => {
  await openMarketplace(page)
  await selectProject(page, a)
  const installed = await openInstalled(page)
  const root = process.env.KB_STUDIO_PROJECT_ROOT
  expect(root, 'release journey must expose project A').toBeTruthy()
  const lockPath = join(root!, '.kb', 'marketplace.lock')
  const originalLock = await readFile(lockPath)
  const missing = 'journey-unpublished-plugin'
  await installed.getByLabel('Plugin package and version').fill(missing)
  await installed.getByRole('button', { name: 'Install', exact: true }).click()
  await expect(installed.getByRole('alert')).toContainText(/not found/i)
  await expect(installed.getByRole('alert')).toContainText(/check the exact package name and package source/i)
  await expect(installed.getByRole('row').filter({ hasText: missing })).toHaveCount(0)
  expect(await readFile(lockPath)).toEqual(originalLock)
})

test('retry an unavailable catalog without losing the project @S-182.8', async ({ page }) => {
  await openMarketplace(page)
  await selectProject(page, a)
  let unavailable = true
  await page.route('**/marketplace/catalog**', async route => {
    if (unavailable) {
      await route.fulfill({ status: 503, json: { message: 'Catalog unavailable' } })
    } else {
      await route.continue()
    }
  })
  const failed = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname.endsWith('/marketplace/catalog') && url.searchParams.get('q') === 'commit' && response.status() === 503
  })
  await page.getByPlaceholder('Search marketplace').fill('commit')
  await failed
  const discover = page.getByRole('tabpanel', { name: 'Discover', exact: true })
  await expect(discover.getByText('Marketplace unavailable', { exact: true })).toBeVisible()
  await expect(discover.getByRole('alert')).toContainText(/check.*Marketplace Registry address.*connection/i)
  unavailable = false
  await discover.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(discover.getByRole('button', { name: id, exact: true })).toBeVisible()
  await expect(page.getByPlaceholder('Search marketplace')).toHaveValue('commit')
  await expect(page.locator('.ant-select-selection-item').filter({ hasText: a }).first()).toHaveText(a)
})

test('show the Commit version installed from CLI @S-182.10', async ({ page }) => {
  await openMarketplace(page)
  await selectProject(page, b)
  const installed = await openInstalled(page)
  const row = installed.getByRole('row').filter({ hasText: id })
  await expect(row).toContainText(version)
  await expect(row.getByRole('switch', { name: `Disable ${id}` })).toBeVisible()
})

test('uninstall a disabled plugin from Marketplace Installed @S-011.9', async ({ page }) => {
  await openMarketplace(page)
  await selectProject(page, a)
  const installed = await openInstalled(page)
  const row = installed.getByRole('row').filter({ hasText: id })
  await row.getByRole('switch', { name: `Disable ${id}` }).click()
  await expect(row.getByRole('switch', { name: `Enable ${id}` })).toBeVisible()
  await row.getByRole('button', { name: 'Uninstall', exact: true }).click()
  await expect(row).toHaveCount(0)
  await page.goto(`${gateway}/p/commit`)
  await expect(page.getByRole('heading', { name: 'Commit', exact: true })).toHaveCount(0)
})
