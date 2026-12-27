import { test, expect, type Page } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' &&
  process.env.KB_STUDIO_EMPTY_PROJECT_PHASE !== '1' && (process.env.KB_ACCESS_MODE ?? 'local') === 'local'

async function runCommand(page: Page, label: string) {
  await page.keyboard.press('ControlOrMeta+k')
  const dialog = page.getByRole('dialog', { name: 'Search Studio' })
  const search = dialog.getByRole('combobox')
  await expect(search).toBeFocused()
  await search.fill(label)
  await dialog.getByRole('option', { name: new RegExp(label, 'i') }).first().click()
  await expect(dialog).toBeHidden()
}

test('registry actions use the selected project @S-120.16', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey with a selected project')
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (value: string) => { Reflect.set(window, 'copiedRegistryUrl', value) } },
      configurable: true,
    })
  })
  await page.goto(`${gateway}/`)
  await expect(page.getByRole('button', { name: 'Search ⌘K' })).toBeVisible({ timeout: 20_000 })
  const projectId = await page.evaluate(() => localStorage.getItem('kb-studio-active-project'))
  expect(projectId).toBeTruthy()
  await runCommand(page, 'Copy Registry URL')
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'copiedRegistryUrl')))
    .toBe(`${gateway}/api/v1/projects/${encodeURIComponent(projectId!)}/rest/studio/registry`)
  const registry = page.waitForRequest(request => new URL(request.url()).pathname ===
    `/api/v1/projects/${encodeURIComponent(projectId!)}/rest/studio/registry`)
  await runCommand(page, 'Refresh Registry')
  await registry
  const invalidateResponsePromise = page.waitForResponse(response =>
    response.request().method() === 'POST' &&
    new URL(response.url()).pathname === `/api/v1/projects/${encodeURIComponent(projectId!)}/rest/cache/invalidate`,
  )
  await runCommand(page, 'Invalidate Cache')
  const invalidateResponse = await invalidateResponsePromise
  expect(invalidateResponse.status()).toBe(200)
  const invalidateBody = await invalidateResponse.json() as {
    ok?: boolean
    data?: { invalidated?: boolean; previousRev?: number; newRev?: number }
  }
  expect(invalidateBody.ok).toBe(true)
  expect(invalidateBody.data?.invalidated).toBe(true)
  await expect(page.getByText(`Cache invalidated! Rev: ${invalidateBody.data?.previousRev ?? 'N/A'} → ${invalidateBody.data?.newRev}`)).toBeVisible()
})

test('registry URL follows project selection @S-120.16', async ({ page }) => {
  const projectA = process.env.KB_STUDIO_PROJECT_ID
  const projectB = process.env.KB_STUDIO_PROJECT_B_ID
  const nameB = process.env.KB_STUDIO_PROJECT_B_NAME
  test.skip(process.env.KB_STUDIO_FRESH_HOST_JOURNEY !== '1' || !projectA || !projectB || !nameB ||
    (process.env.KB_ACCESS_MODE ?? 'local') !== 'local', 'Requires two registered local projects')
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (value: string) => { Reflect.set(window, 'copiedRegistryUrl', value) } },
      configurable: true,
    })
  })
  await page.goto(`${gateway}/`)
  await page.evaluate(id => localStorage.setItem('kb-studio-active-project', id!), projectA)
  await page.reload()
  await page.getByRole('button', { name: /Active project:/ }).click()
  await page.getByRole('menuitem', { name: nameB!, exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${nameB}` })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+k')
  const dialog = page.getByRole('dialog', { name: 'Search Studio' })
  await dialog.getByRole('combobox').fill('Copy Registry URL')
  await dialog.getByRole('option', { name: /Copy Registry URL/i }).click()
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'copiedRegistryUrl')))
    .toBe(`${gateway}/api/v1/projects/${encodeURIComponent(projectB!)}/rest/studio/registry`)
})

test('registry actions report clipboard and refresh failures separately @S-120.16', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey with a selected project')
  test.setTimeout(60_000)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async () => { throw new Error('Clipboard denied') } },
      configurable: true,
    })
  })
  await page.goto(`${gateway}/`)
  await expect(page.getByRole('button', { name: 'Search ⌘K' })).toBeVisible({ timeout: 20_000 })
  const projectId = await page.evaluate(() => localStorage.getItem('kb-studio-active-project'))
  expect(projectId).toBeTruthy()
  await runCommand(page, 'Copy Registry URL')
  await expect(page.getByText(/Failed to copy registry URL: Clipboard denied/)).toBeVisible()
  await page.route('**/rest/studio/registry', route => route.fulfill({ status: 500, body: 'Registry unavailable' }))
  await runCommand(page, 'Refresh Registry')
  await expect(page.getByText(/Failed to refresh registry:/)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Failed to refresh registry:/)).toBeHidden({ timeout: 15_000 })
  const invalidateResponsePromise = page.waitForResponse(response =>
    response.request().method() === 'POST' &&
    new URL(response.url()).pathname === `/api/v1/projects/${encodeURIComponent(projectId!)}/rest/cache/invalidate`,
  )
  await runCommand(page, 'Invalidate Cache')
  const invalidateResponse = await invalidateResponsePromise
  expect(invalidateResponse.status()).toBe(200)
  const invalidateBody = await invalidateResponse.json() as {
    ok?: boolean
    data?: { invalidated?: boolean; previousRev?: number; newRev?: number }
  }
  expect(invalidateBody.ok).toBe(true)
  expect(invalidateBody.data?.invalidated).toBe(true)
  await expect(page.getByText(`Cache invalidated! Rev: ${invalidateBody.data?.previousRev ?? 'N/A'} → ${invalidateBody.data?.newRev}`)).toBeVisible()
  await expect(page.getByText(/Failed to refresh registry:/)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Failed to invalidate cache:/)).toHaveCount(0)
})
