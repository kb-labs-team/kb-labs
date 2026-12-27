import { test, expect } from '@playwright/test'
import { openInstalledStudio } from '../../installed-studio'

const projectId = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID
const hasGreetFixture = process.env.KB_STUDIO_GREET_WORKFLOW_ID === 'greet'

async function openGreetForm(page: import('@playwright/test').Page) {
  test.skip(!projectId || !hasGreetFixture, 'Requires the installed greet workflow fixture')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await openInstalledStudio(page, '/p/workflows/definitions')
  const row = page.getByRole('row').filter({ hasText: 'greet' })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Run' }).click()
  return page.getByRole('dialog')
}

test('greet launch sends one accepted request and opens the live run @S-022.6', async ({ page }) => {
  const dialog = await openGreetForm(page)
  await page.getByLabel('name').fill('Ada')
  let submissions = 0
  page.on('request', request => {
    if (request.method() === 'POST' && /workflows\/greet\/runs/.test(request.url())) submissions += 1
  })
  const acceptedRun = page.waitForResponse(response => response.request().method() === 'POST' && /workflows\/greet\/runs/.test(response.url()))
  await dialog.getByRole('button', { name: 'Run' }).click()
  expect((await acceptedRun).ok()).toBe(true)
  await expect(page).toHaveURL(/\/p\/workflows\/runs\/.+/, { timeout: 30_000 })
  expect(submissions).toBe(1)
})

test('rejected launch preserves inputs and allows a successful retry @S-022.7', async ({ page }) => {
  const dialog = await openGreetForm(page)
  const input = page.getByLabel('name')
  await input.fill('Ada')

  await page.context().setOffline(true)
  try {
    await dialog.getByRole('button', { name: 'Run' }).click()
    await expect(dialog.getByRole('alert')).toBeVisible({ timeout: 15_000 })
    await expect(input).toHaveValue('Ada')
  } finally {
    await page.context().setOffline(false)
  }

  await input.fill('Grace')
  await dialog.getByRole('button', { name: 'Run' }).click()
  await expect(page).toHaveURL(/\/p\/workflows\/runs\/.+/, { timeout: 30_000 })
  await expect(page.getByRole('heading', { name: 'greet', exact: true })).toBeVisible()
})
