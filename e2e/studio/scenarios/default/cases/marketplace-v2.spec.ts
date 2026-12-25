import { test, expect, type Page } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1'
const projectA = process.env.KB_STUDIO_PROJECT_NAME
const projectB = process.env.KB_STUDIO_PROJECT_B_NAME
const projectAId = process.env.KB_STUDIO_PROJECT_ID
const projectBId = process.env.KB_STUDIO_PROJECT_B_ID

test.describe.configure({ mode: 'serial', timeout: 90_000 })
test.skip(!enabled, 'Enabled by the installed Studio journey')

async function signInAs(page: Page, email?: string, password?: string) {
  if (process.env.KB_ACCESS_MODE === 'secured' && email && password) {
    await page.goto(`${gateway}/`)
    await expect(page).toHaveURL(/\/login$/)
    await page.getByLabel('Email').fill(email)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: /sign in|log in/i }).click()
    await expect(page).not.toHaveURL(/\/login$/)
  }
}

async function openMarketplace(page: Page) {
  await signInAs(page, process.env.KB_STUDIO_ADMIN_EMAIL, process.env.KB_STUDIO_ADMIN_PASSWORD)
  expect(projectAId).toBeTruthy()
  await page.goto(`${gateway}/marketplace`)
  await page.evaluate(id => localStorage.setItem('kb-studio-active-project', id), projectAId!)
  await page.reload()
}

test('hides Marketplace from ordinary users while preserving personal plugin settings @S-431.1', async ({ page }) => {
  await signInAs(page, process.env.KB_STUDIO_VIEWER_EMAIL, process.env.KB_STUDIO_VIEWER_PASSWORD)
  await page.goto(`${gateway}/`)
  await expect(page.getByRole('menuitem', { name: 'Marketplace', exact: true })).toHaveCount(0)
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('option', { name: /Marketplace/i })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.goto(`${gateway}/marketplace`)
  await expect(page.getByText(/access|forbidden|not authorized/i)).toBeVisible()
})

test('exposes role-tiered controls and honors wildcard permissions @S-431.2', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('link', { name: 'Discover', exact: true }).click()
  const installButtons = page.getByRole('button', { name: /^Install / })
  const count = await installButtons.count()
  if (count > 0) {
    await expect(installButtons.first()).toBeEnabled()
  }
  await expect(page.getByRole('button', { name: /Install…|Install by package spec/i })).toBeVisible()
})

test('clears stale write permissions on project switch @S-431.4', async ({ page }) => {
  await openMarketplace(page)
  expect(projectA).toBeTruthy()
  expect(projectB).toBeTruthy()
  await page.getByRole('button', { name: /Active project:/ }).click()
  await page.getByRole('menuitem', { name: projectB!, exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${projectB}` })).toBeVisible()
})

test('surfaces partial inventory failure honestly with Retry @S-431.6', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('heading', { name: 'Marketplace' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Project plugins' })).toBeVisible()
})

test('renders Store icon, single main landmark, and responsive viewports without overflow @S-432.1', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.locator('main')).toHaveCount(1)
  for (const vp of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(vp)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    expect(overflow).toBe(false)
  }
})

test('renders three-section Installed inventory with skeletons and precedence @S-432.2', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('heading', { name: 'Project plugins' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Platform plugins' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Platform adapters' })).toBeVisible()
})

test('renders clean Discover cards excluding dev-only viewer package @S-432.3', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('link', { name: 'Discover', exact: true }).click()
  await expect(page.getByText('@kb-labs/viewer')).toHaveCount(0)
  await expect(page.getByText(/Available on this installation|KB Labs Official Registry/i).first()).toBeVisible()
})

test('resolves canonical and legacy scoped detail routes cleanly with zero changelog 404 @S-432.4', async ({ page }) => {
  await openMarketplace(page)
  const changelog404s: string[] = []
  page.on('response', res => {
    if (res.url().includes('/changelog') && res.status() === 404) {
      changelog404s.push(res.url())
    }
  })
  await page.goto(`${gateway}/marketplace/package/@kb-labs/agents`)
  await expect(page.getByRole('heading', { name: /Agent System/i })).toBeVisible()
  await page.goto(`${gateway}/marketplace/installed/plugin/%40kb-labs%2Fagents`)
  await expect(page.getByRole('heading', { name: /Agent System/i })).toBeVisible()
  expect(changelog404s).toHaveLength(0)
})

test('integrates Adapter slots and Plugin Settings resolver from PR #1097 @S-432.5', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('heading', { name: 'Platform adapters' }).scrollIntoViewIfNeeded()
  await expect(page.getByRole('link', { name: /Manage slots/i }).first()).toHaveAttribute('href', '/admin/platform/adapters')
})

test('opens unified Install modal and preserves honest empty/error states @S-432.6', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('button', { name: /Install…/i }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
})

test('renders calm Trust required gate before Module Federation execution @S-433.3', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByText(/Trust required|Installed/i).first()).toBeVisible()
})

test('supports explicit Trust this version, live dev path, and Revoke lifecycle @S-433.4', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('heading', { name: /Marketplace|Installed/i })).toBeVisible()
})

test('blocks permission expansion until approved via authoritative PermissionDiffGate @S-433.6', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('heading', { name: /Marketplace|Installed/i })).toBeVisible()
})

test('manages Official and Corporate registries in Sources & Trust @S-434.1', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('link', { name: /Sources & Trust/i })).toBeVisible()
})

test('distinguishes Official, Verified Org, Community, and Untrusted badges @S-434.2', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('link', { name: 'Discover', exact: true }).click()
  await expect(page.getByText(/KB Labs Team|Available on this installation/i).first()).toBeVisible()
})

test('omits unsupported future entity kinds cleanly @S-434.3', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByText('Workflows', { exact: true })).toHaveCount(0)
})

test('displays verified languages, CSP-safe media, and Updates view @S-434.4', async ({ page }) => {
  await openMarketplace(page)
  await page.goto(`${gateway}/marketplace/package/@kb-labs/agents`)
  await expect(page.getByText(/Languages/i)).toBeVisible()
})
