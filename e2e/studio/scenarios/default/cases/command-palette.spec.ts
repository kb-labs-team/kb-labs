import { test, expect } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' &&
  process.env.KB_STUDIO_EMPTY_PROJECT_PHASE !== '1' && (process.env.KB_ACCESS_MODE ?? 'local') === 'local'

for (const theme of ['light', 'dark']) {
  test(`Studio command palette keyboard navigation in ${theme} @S-120.14`, async ({ page }) => {
    test.skip(!enabled, 'Requires the local Studio journey with a selected project')
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme)
    await page.goto(`${gateway}/projects`)
    const searchButton = page.getByRole('button', { name: 'Search ⌘K' })
    await expect(searchButton).toBeVisible({ timeout: 20_000 })
    await page.keyboard.press('ControlOrMeta+k')
    const dialog = page.getByRole('dialog', { name: 'Search Studio' })
    const search = dialog.getByRole('combobox')
    await expect(search).toBeFocused()
    await search.fill('Dashboard')
    const option = dialog.getByRole('option', { name: /Dashboard/ }).first()
    await expect(option).toBeVisible()
    await expect(option).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')
    await expect(dialog).toBeHidden()
    await expect(page).toHaveURL(url => url.pathname === '/')
    await searchButton.click()
    await expect(search).toHaveValue('')
    await page.keyboard.press('ArrowDown')
    await expect(dialog.getByRole('option', { selected: true })).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await page.setViewportSize({ width: 390, height: 700 })
    await searchButton.click()
    await search.fill('no-such-command-120-14')
    await expect(dialog.getByText(/No results/)).toBeVisible()
    await expect(search).toBeFocused()
  })
}

for (const initial of [
  { choice: 'Light', system: 'light', displayed: 'light', target: 'dark' },
  { choice: 'Dark', system: 'dark', displayed: 'dark', target: 'light' },
  { choice: 'Automatic', system: 'light', displayed: 'light', target: 'dark' },
  { choice: 'Automatic', system: 'dark', displayed: 'dark', target: 'light' },
] as const) {
  test(`Studio palette switches from ${initial.choice} with ${initial.system} system theme @S-120.15`, async ({ page }) => {
    test.skip(!enabled, 'Requires the local Studio journey with a selected project')
    await page.emulateMedia({ colorScheme: initial.system })
    await page.goto(`${gateway}/settings`)
    const theme = page.getByRole('radiogroup', { name: 'Theme' })
    await theme.getByRole('radio', { name: initial.choice, exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', initial.displayed)
    await page.keyboard.press('ControlOrMeta+k')
    const dialog = page.getByRole('dialog', { name: 'Search Studio' })
    await dialog.getByRole('combobox').fill('theme')
    await dialog.getByRole('option', { name: new RegExp(`Switch to ${initial.target} theme`, 'i') }).click()
    await expect(dialog).toBeHidden()
    await expect(page.locator('html')).toHaveAttribute('data-theme', initial.target)
    const target = initial.target === 'dark' ? 'Dark' : 'Light'
    await expect(theme.getByRole('radio', { name: target, exact: true })).toBeChecked()
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', initial.target)
    await expect(theme.getByRole('radio', { name: target, exact: true })).toBeChecked()
  })
}
