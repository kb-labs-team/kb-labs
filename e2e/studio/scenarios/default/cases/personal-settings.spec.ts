import { test, expect } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1'
const local = (process.env.KB_ACCESS_MODE ?? 'local') === 'local'

test.skip(!enabled || !local, 'Enabled in the local fresh-host journey')

test('appearance choices align and support keyboard navigation @S-362.9', async ({ page }) => {
  await page.goto(`${gateway}/settings`)
  const group = page.getByRole('radiogroup', { name: 'Theme' })
  const cards = group.locator('[data-choice-card]')
  await expect(cards).toHaveCount(3)
  const boxes = await cards.evaluateAll(elements => elements.map(element => {
    const box = element.getBoundingClientRect()
    return { width: box.width, height: box.height }
  }))
  expect(Math.max(...boxes.map(box => box.width)) - Math.min(...boxes.map(box => box.width))).toBeLessThanOrEqual(1)
  expect(Math.max(...boxes.map(box => box.height)) - Math.min(...boxes.map(box => box.height))).toBeLessThanOrEqual(1)
  await group.getByRole('radio', { name: 'Dark', exact: true }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(group.getByRole('radio', { name: 'Light', exact: true })).toBeChecked()
  await page.setViewportSize({ width: 800, height: 600 })
  await expect(group.getByRole('radio', { name: 'Automatic', exact: true })).toBeVisible()
})

test('personal preferences remain available across settings pages @S-362.9', async ({ page }) => {
  await page.goto(`${gateway}/`)
  await page.getByRole('menuitem', { name: /Settings$/ }).click()
  const panel = page.locator('aside').first()
  await expect(page.getByRole('heading', { name: 'Appearance', exact: true })).toBeVisible()
  await expect(panel.getByRole('menuitem', { name: 'Appearance' })).toHaveAttribute('aria-current', 'page')
  for (const theme of ['Dark', 'Light', 'Automatic']) {
    const option = page.getByRole('radio', { name: theme, exact: true })
    await option.click()
    await expect(option).toBeChecked()
  }
  await page.getByRole('radio', { name: /Large/ }).check()
  await expect(page.getByRole('radio', { name: /Large/ })).toBeChecked()
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.getByRole('radio', { name: /Large/ }).check()
  for (const [name, path] of [
    ['Navigation', '/settings/navigation'],
    ['Data & Privacy', '/settings/privacy'],
    ['Experimental', '/settings/experimental'],
  ]) {
    await panel.getByRole('menuitem', { name: new RegExp(`${name}$`) }).click()
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    await expect(page.getByRole('tab')).toHaveCount(0)
    await page.reload()
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    if (name === 'Navigation') {
      await expect(page.getByRole('button', { name: 'Add Category' })).toBeVisible()
    } else if (name === 'Data & Privacy') {
      await expect(page.getByRole('button', { name: 'Export Settings' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Import Settings' })).toBeVisible()
      await page.getByRole('button', { name: 'Clear All Data' }).click()
      await expect(page.getByText('Clear all local data?', { exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Cancel' }).click()
    } else {
      await expect(page.getByRole('switch').first()).toBeVisible()
    }
  }
  await panel.getByRole('menuitem', { name: /Appearance$/ }).click()
  await expect(page.getByRole('radio', { name: 'Automatic', exact: true })).toBeChecked()
  await expect(page.getByRole('radio', { name: /Large/ })).toBeChecked()
  await expect(page.getByRole('radio', { name: /Large/ })).toBeChecked()
  await page.setViewportSize({ width: 800, height: 600 })
  await expect(page.getByRole('heading', { name: 'Appearance', exact: true })).toBeVisible()
})
