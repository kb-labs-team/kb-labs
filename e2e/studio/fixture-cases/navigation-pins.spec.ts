import { test, expect } from '@playwright/test'
import { marketplaceFixture } from '../fixtures/marketplace'

const gateway = (process.env.GATEWAY_URL ?? 'http://localhost:3020').replace(/\/+$/, '')

test('personal navigation pins contributed pages once @S-362.10', async ({ page }) => {
  await marketplaceFixture(page)
  let available = true
  await page.route('**/api/v1/projects/*/rest/studio/registry', route => route.fulfill({
    json: { ok: true, data: {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: new Date().toISOString(),
      plugins: available ? ['Alpha', 'Beta'].map(name => ({
        pluginId: name.toLowerCase(), displayName: name, remoteName: name.toLowerCase(),
        remoteEntryUrl: '/missing-remote.js',
        navigation: { section: 'delivery' },
        pages: [{ id: name.toLowerCase(), title: name, route: '/p/' + name.toLowerCase(), entry: './Page' }],
        menus: [{ id: name.toLowerCase(), label: name, target: name.toLowerCase() }],
      })) : [],
    } },
  }))
  await page.goto(gateway)
  const rail = page.getByRole('menu', { name: 'Workspace' })
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Navigation', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Pin Alpha to sidebar' }).check()
  await page.getByRole('button', { name: 'Add section' }).click()
  await page.getByRole('textbox', { name: 'Section name' }).fill('Tools')
  await page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: 'Section for Beta' }) }).click()
  await page.locator('.ant-select-dropdown:visible').getByText('Tools', { exact: true }).click()
  await expect(rail.getByRole('menuitem', { name: 'Alpha', exact: true })).toBeVisible()
  await rail.getByRole('menuitem', { name: 'Apps', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Alpha', exact: true })).toHaveCount(1)
  await rail.getByRole('menuitem', { name: 'Alpha', exact: true }).click()
  await expect(page).toHaveURL(/\/p\/alpha$/)
  await page.reload()
  await expect(rail.getByRole('menuitem', { name: 'Alpha', exact: true })).toHaveAttribute('aria-current', 'page')
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await rail.getByRole('menuitem', { name: 'Alpha', exact: true }).click()
  await expect(page).toHaveURL(/\/p\/alpha$/)
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Navigation', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Pin Alpha to sidebar' }).uncheck()
  await expect(rail.getByRole('menuitem', { name: 'Alpha', exact: true })).toHaveCount(0)
  await rail.getByRole('menuitem', { name: 'Apps', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Alpha', exact: true })).toHaveCount(1)
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Navigation', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Pin Alpha to sidebar' }).check()
  await rail.getByRole('menuitem', { name: 'Alpha', exact: true }).click()
  available = false
  await page.reload()
  await expect(rail.getByRole('menuitem', { name: 'Alpha', exact: true })).toHaveCount(0)
  await rail.getByRole('menuitem', { name: 'Home', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Dashboard', exact: true })).toBeVisible()
})
