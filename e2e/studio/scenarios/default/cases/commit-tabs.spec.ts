import { test, expect } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' &&
  process.env.KB_STUDIO_EMPTY_PROJECT_PHASE !== '1' && (process.env.KB_ACCESS_MODE ?? 'local') === 'local'

test('Commit tabs preserve existing query parameters during keyboard navigation @S-352.3', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey with Commit installed')
  await page.goto(`${gateway}/p/commit?source=studio`)

  const planTab = page.getByRole('tab', { name: /Commit Plan/ })
  const filesTab = page.getByRole('tab', { name: /Files/ })
  await expect(planTab).toBeVisible({ timeout: 20_000 })
  await expect(filesTab).toBeVisible()
  await expect(planTab).toHaveAttribute('aria-selected', 'true')

  await planTab.focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(filesTab).toHaveAttribute('aria-selected', 'true')
  let url = new URL(page.url())
  expect(url.searchParams.get('source')).toBe('studio')
  expect(url.searchParams.get('tab')).toBe('files')

  await filesTab.focus()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  await expect(planTab).toHaveAttribute('aria-selected', 'true')
  url = new URL(page.url())
  expect(url.searchParams.get('source')).toBe('studio')
  expect(url.searchParams.has('tab')).toBe(false)
})
