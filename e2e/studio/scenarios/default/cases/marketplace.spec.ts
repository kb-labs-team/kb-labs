import { test, expect, type Page } from '@playwright/test'
import { buildStudioMutationHeaders } from '@kb-labs/e2e-shared/studio-guards.js'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1'
const projectA = process.env.KB_STUDIO_PROJECT_NAME
const projectB = process.env.KB_STUDIO_PROJECT_B_NAME
const projectAId = process.env.KB_STUDIO_PROJECT_ID
const projectBId = process.env.KB_STUDIO_PROJECT_B_ID

test.describe.configure({ mode: 'serial', timeout: 90_000 })
test.skip(!enabled, 'Enabled by the installed Studio journey')

async function signInIfSecured(page: Page) {
  if (process.env.KB_ACCESS_MODE === 'secured') {
    await page.goto(`${gateway}/`)
    await expect(page).toHaveURL(/\/login$/)
    await page.getByLabel('Email').fill(process.env.KB_STUDIO_ADMIN_EMAIL!)
    await page.getByLabel('Password').fill(process.env.KB_STUDIO_ADMIN_PASSWORD!)
    await page.getByRole('button', { name: /sign in|log in/i }).click()
    await expect(page).not.toHaveURL(/\/login$/)
  }
}

async function open(page: Page) {
  await signInIfSecured(page)
  expect(projectAId).toBeTruthy()
  expect(projectA).toBeTruthy()
  await page.goto(`${gateway}/marketplace`)
  await page.evaluate(id => localStorage.setItem('kb-studio-active-project', id), projectAId!)
  await page.reload()
  await expect(page.getByRole('button', { name: `Active project: ${projectA}` })).toBeVisible()
}

async function select(page: Page, name: string) {
  await page.getByRole('button', { name: /Active project:/ }).click()
  await page.getByRole('menuitem', { name, exact: true }).click()
}

function catalogLink(page: Page, name: string) {
  return page.getByRole('navigation', { name: 'Marketplace navigation' }).getByRole('link', { name, exact: true })
}
async function homeActivity(page: Page) {
  await page.getByRole('menuitem', { name: 'Home', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Activity', exact: true }).click()
}
async function kindFilter(page: Page, name: string) {
  await page.getByText(name, { exact: true }).first().click()
}
async function discover(page: Page, query: string, source: string) {
  await catalogLink(page, 'Discover').click()
  await expect(catalogLink(page, 'Discover')).toHaveAttribute('aria-current', 'page')
  await page.getByPlaceholder('Search packages').fill(query)
  await page.getByRole('combobox', { name: 'Package source' }).press('ArrowDown')
  await page.locator('.ant-select-dropdown:visible').getByText(source, { exact: true }).click()
}

async function confirm(page: Page, name: string, kind?: string) {
  await page.getByRole('button', { name: `Install ${kind ?? name}`, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: `Install ${name}` })
  await expect(dialog.getByText('Declared permissions', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Target', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Confirm install' }).click()
}

test('Installed and Discover reflect project and platform scope @S-182.1 @S-182.2 @S-182.4 @S-182.8 @S-182.10 @S-182.11', async ({ page }) => {
  await open(page)
  await expect(catalogLink(page, 'Installed')).toHaveAttribute('aria-current', 'page')
  await kindFilter(page, 'Plugins')
  await expect(page.getByRole('heading', { name: /^(Project plugins|Platform plugins|Plugins)$/ }).first()).toBeVisible()
  await kindFilter(page, 'Adapters')
  await expect(page.getByRole('heading', { name: 'Platform adapters' })).toBeVisible()
  await page.getByText('All', { exact: true }).first().click()
  await page.getByPlaceholder('Search packages').fill('@kb-labs/commit')
  await discover(page, '@kb-labs/commit', 'Available on this installation')
  await page.getByRole('link', { name: 'Commit Generator' }).click()
  await expect(page.getByRole('heading', { name: 'Commit Generator' })).toBeVisible()
  await page.getByRole('tab', { name: 'Overview' }).click()
  await expect(page.getByText(/^(Package ID|Plugin ID)$/)).toBeVisible()
  await page.getByRole('tab', { name: 'Permissions' }).click()
  await expect(page.getByText(/filesystem/i).first()).toBeVisible()
  await page.getByRole('link', { name: /Back to Marketplace/ }).click()
  await expect(page.getByPlaceholder('Search packages')).toHaveValue('@kb-labs/commit')
  await page.getByPlaceholder('Search packages').fill('no-such-package-182')
  await page.getByRole('button', { name: /^(Reset filters|Reset search)$/ }).click()
  await expect(page.getByPlaceholder('Search packages')).toHaveValue('')
  expect(projectB).toBeTruthy()
  await select(page, projectB!)
  await catalogLink(page, 'Installed').click()
  await expect(page.getByRole('link', { name: 'Commit Generator', exact: true })).toHaveCount(0)
})

test('the installed inventory reloads for the selected project @S-182.7', async ({ page }) => {
  await open(page)
  expect(projectB).toBeTruthy()
  await select(page, projectB!)
  await expect(page.getByRole('button', { name: `Active project: ${projectB}` })).toBeVisible()
  const response = page.waitForResponse(result => {
    const url = new URL(result.url())
    return url.pathname === '/api/v1/plugins' && url.searchParams.get('projectId') === projectBId
  })
  await page.reload()
  expect((await response).status()).toBe(200)
  await expect(page.getByRole('heading', { name: /^(Project plugins|Plugins)$/ }).first()).toBeVisible()
  await expect(page.getByText('Project plugins could not be loaded.')).toHaveCount(0)
})

test('Commit assistant keeps an editable draft after a failed question @S-182.14', async ({ page }) => {
  await open(page)
  await discover(page, '@kb-labs/commit', 'Available on this installation')
  await page.getByRole('link', { name: 'Commit Generator' }).click()
  await page.getByRole('button', { name: 'AI Assistant' }).click()
  const modal = page.getByRole('dialog')
  const input = modal.getByRole('textbox')
  await expect(input).toBeFocused()
  await modal.getByRole('button', { name: 'Permissions', exact: true }).click()
  await expect(input).toHaveValue(/permissions/i)
  await input.fill('Which files can it read?')
  await page.context().setOffline(true)
  try {
    await input.press('Control+Enter')
    await expect(modal.getByRole('alert')).toBeVisible()
    await expect(input).toHaveValue('Which files can it read?')
  } finally {
    await page.context().setOffline(false)
  }
  await page.setViewportSize({ width: 390, height: 600 })
  await expect(input).toBeInViewport()
  await expect(modal.getByRole('button', { name: 'Ask', exact: true })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(modal).toBeHidden()
})

test('reviewing Commit permissions and cancelling submits no installation @S-182.15', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 675 })
  await open(page)
  await discover(page, '@kb-labs/commit', 'Available on this installation')
  const installs: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/v1/plugins/install') installs.push(request.url())
  })
  await page.getByRole('button', { name: 'Install Commit Generator' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText(projectA!)
  await expect(dialog).toContainText(projectAId!)
  await expect(dialog).toContainText('Declared permissions')
  await expect(dialog.getByRole('button', { name: 'Confirm install' })).toBeInViewport({ ratio: 1 })
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  expect(installs).toHaveLength(0)
})

test('install and manage Commit in Project A @S-182.3 @S-182.6 @S-182.9 @S-182.12', async ({ page }) => {
  await open(page)
  expect(projectB).toBeTruthy()
  const initial = await page.request.get(`${gateway}/api/v1/plugins`, { params: { projectId: projectAId! } })
  expect(initial.ok()).toBeTruthy()
  const inventory = await initial.json() as { data: Array<{ id: string }> }
  expect(inventory.data.some(item => item.id === '@kb-labs/commit')).toBe(false)
  await discover(page, '@kb-labs/commit', 'Available on this installation')
  await page.getByRole('link', { name: 'Commit Generator' }).click()
  const submissions: unknown[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/plugins/install') {
      submissions.push(request.postDataJSON())
    }
  })
  let installed = false
  try {
    await confirm(page, 'Commit Generator')
    await expect.poll(() => submissions).toEqual([expect.objectContaining({ projectId: projectAId })])
    await page.getByRole('button', { name: 'Continue in background' }).click()
    await select(page, projectB!)
    await expect.poll(async () => {
      const result = await page.request.get(`${gateway}/api/v1/plugins`, { params: { projectId: projectAId! } })
      const data = await result.json() as { data: Array<{ id: string }> }
      installed = data.data.some(item => item.id === '@kb-labs/commit')
      return installed
    }, { timeout: 60_000 }).toBe(true)
    const b = await page.request.get(`${gateway}/api/v1/plugins`, { params: { projectId: projectBId! } })
    const bData = await b.json() as { data: Array<{ id: string }> }
    expect(bData.data.some(item => item.id === '@kb-labs/commit')).toBe(false)
    await select(page, projectA!)
    await homeActivity(page)
    await page.getByRole('tab', { name: 'History' }).click()
    const activity = page.getByRole('button', { name: /Install @kb-labs\/commit/ }).first()
    await expect(activity).toBeVisible()
    await activity.click()
    await expect(page.getByLabel('Activity details')).toContainText('Target project: ' + projectAId)
    await page.getByRole('menuitem', { name: /Marketplace$/ }).click()
    await catalogLink(page, 'Installed').click()
    const row = page.locator('article').filter({ has: page.getByRole('link', { name: 'Commit Generator', exact: true }) })
    await expect(row).toBeVisible()
    await row.getByRole('switch').click()
    await expect(row.getByRole('switch')).toHaveAttribute('aria-checked', 'false')
    await row.getByRole('switch').click()
    await expect(row.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
    await row.getByRole('button', { name: /More actions/ }).click()
    await page.getByRole('menuitem', { name: 'Remove' }).click()
    const dialog = page.getByRole('dialog', { name: /Remove Commit Generator/ })
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: /More actions/ }).click()
    await page.getByRole('menuitem', { name: 'Remove' }).click()
    await expect(dialog).toContainText(projectA!)
    await dialog.getByRole('button', { name: 'Confirm removal' }).click()
    await expect(row).toHaveCount(0)
    installed = false
    expect(submissions).toHaveLength(1)
  } finally {
    if (installed) {
      const headers = await buildStudioMutationHeaders(page, gateway)
      await page.request.post(`${gateway}/api/v1/plugins/uninstall`, { headers, data: { projectId: projectAId, packageId: '@kb-labs/commit' } })
    }
  }
})

test('direct package errors leave inventory unchanged @S-182.5', async ({ page }) => {
  await open(page)
  await page.goto(`${gateway}/plugins`)
  await page.getByLabel('Package specification').fill('@kb-labs/unknown-package')
  await page.getByRole('button', { name: 'Review install', exact: true }).click()
  await page.getByRole('dialog', { name: 'Install @kb-labs/unknown-package' }).getByRole('button', { name: 'Confirm install' }).click()
  await expect(page.getByRole('alert')).toContainText(/not found/i)
  await page.getByRole('dialog', { name: 'Install @kb-labs/unknown-package' }).getByRole('button', { name: 'Cancel' }).click()
  await homeActivity(page)
  await page.getByRole('tab', { name: 'History' }).click()
  const activity = page.getByRole('button', { name: /Install @kb-labs\/unknown-package/ }).first()
  await expect(activity).toBeVisible()
  await activity.click()
  await expect(page.getByLabel('Activity details')).toContainText('failed')
})

test('platform checkout inventory has no project controls @S-182.13', async ({ page }) => {
  const name = process.env.KB_STUDIO_PLATFORM_PROJECT_NAME
  test.skip(!name, 'Platform checkout must be registered by the journey fixture')
  await open(page)
  await select(page, name!)
  const rows = page.locator('article').filter({ has: page.getByText('Platform', { exact: true }) })
  await expect(rows.first()).toBeVisible()
  await expect(rows.getByRole('switch')).toHaveCount(0)
  await expect(rows.getByRole('button', { name: /More actions/ })).toHaveCount(0)
})

test('browse Registry packages and inspect canonical identities @S-342.1 @S-342.2', async ({ page }) => {
  test.skip(!process.env.KB_JOURNEY_MARKETPLACE_REGISTRY_URL, 'Requires the isolated public Registry fixture')
  await open(page)
  await discover(page, '', 'Registry')
  await expect(page.getByRole('link', { name: 'commit', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'adapters-vibeproxy', exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'commit', exact: true }).click()
  await expect(page.getByText('@kb-labs/commit', { exact: true })).toBeVisible()
})

test('install Registry packages at their declared scopes @S-342.3 @S-342.4', async ({ page }) => {
  test.skip(!process.env.KB_JOURNEY_MARKETPLACE_REGISTRY_URL, 'Requires the isolated trusted Registry fixture')
  await open(page)
  const initial = await page.request.get(`${gateway}/api/v1/marketplace/packages`, { params: { scope: 'platform', kind: 'adapter' } })
  expect(initial.ok()).toBeTruthy()
  const inventory = await initial.json() as { data: { entries: Array<{ id: string }> } }
  expect(inventory.data.entries.some(item => item.id === '@kb-labs/adapters-vibeproxy')).toBe(false)
  const projectInventory = await page.request.get(`${gateway}/api/v1/plugins`, { params: { projectId: projectAId! } })
  const plugins = await projectInventory.json() as { data: Array<{ id: string }> }
  expect(plugins.data.some(item => item.id === '@kb-labs/commit')).toBe(false)
  let pluginInstalled = false
  let adapterInstalled = false
  try {
    await discover(page, '@kb-labs/commit', 'Registry')
    await page.getByRole('link', { name: 'commit', exact: true }).click()
    const pluginResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/plugins/install-from-registry')
    await confirm(page, 'commit', 'plugin')
    const installedPlugin = await pluginResponse
    expect(installedPlugin.ok()).toBeTruthy()
    expect(installedPlugin.request().postDataJSON()).toMatchObject({ projectId: projectAId, spec: expect.stringMatching(/^@kb-labs\/commit@/) })
    pluginInstalled = true
    await page.getByRole('link', { name: /Back to Marketplace/ }).click()
    await page.getByPlaceholder('Search packages').fill('@kb-labs/adapters-vibeproxy')
    await page.getByRole('link', { name: 'adapters-vibeproxy', exact: true }).click()
    const adapterResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/marketplace/packages/adapters/install')
    await confirm(page, 'adapters-vibeproxy', 'adapter')
    const installedAdapter = await adapterResponse
    expect(installedAdapter.ok()).toBeTruthy()
    expect(installedAdapter.request().postDataJSON()).toMatchObject({ spec: expect.stringMatching(/^@kb-labs\/adapters-vibeproxy@/) })
    adapterInstalled = true
    await page.getByRole('link', { name: /Back to Marketplace/ }).click()
    await catalogLink(page, 'Installed').click()
    await kindFilter(page, 'Adapters')
    const row = page.locator('article').filter({ hasText: /vibeproxy/i })
    await expect(row).toBeVisible()
    await expect(row.getByRole('switch')).toHaveCount(0)
    await expect(row.getByRole('button', { name: /More actions/ })).toHaveCount(0)
  } finally {
    const headers = await buildStudioMutationHeaders(page, gateway)
    if (pluginInstalled) await page.request.post(`${gateway}/api/v1/plugins/uninstall`, {
      headers,
      data: { projectId: projectAId, packageId: '@kb-labs/commit' },
    })
    if (adapterInstalled) await page.request.post(`${gateway}/api/v1/marketplace/packages/uninstall`, {
      headers,
      data: { scope: 'platform', packageIds: ['@kb-labs/adapters-vibeproxy'] },
    })
  }
})

const projectAName = projectA ?? 'Project-A'

test('Host project plugin inventory accepts only the registered project ID @S-196.10', async ({ page }) => {
  await signInIfSecured(page)

  const projectsResponse = await page.request.get(`${gateway}/api/v1/projects`)
  expect(projectsResponse.ok()).toBeTruthy()
  const projectsPayload = await projectsResponse.json() as {
    ok: true
    data: Array<{ id: string; name: string; path: string }>
  }
  const project = projectsPayload.data.find((item) => item.name === projectAName)
  expect(project, `The fixture must have a registered ${projectAName} project`).toBeTruthy()

  const byId = await page.request.get(`${gateway}/api/v1/plugins`, { params: { projectId: project!.id } })
  expect(byId.status()).toBe(200)
  expect(await byId.json()).toMatchObject({ ok: true, data: expect.any(Array) })

  const byName = await page.request.get(`${gateway}/api/v1/plugins`, { params: { projectId: project!.name } })
  expect(byName.status()).toBe(404)
  expect(await byName.json()).toMatchObject({ ok: false, error: { code: 'KB_PROJECT_UNKNOWN' } })

  const byPath = await page.request.get(`${gateway}/api/v1/plugins`, { params: { projectId: project!.path } })
  expect(byPath.status()).toBe(404)
  expect(await byPath.json()).toMatchObject({ ok: false, error: { code: 'KB_PROJECT_UNKNOWN' } })

  const unknownId = await page.request.get(`${gateway}/api/v1/plugins`, { params: { projectId: 'prj_does_not_exist' } })
  expect(unknownId.status()).toBe(404)
  expect(await unknownId.json()).toMatchObject({ ok: false, error: { code: 'KB_PROJECT_UNKNOWN' } })

  const installByName = await page.request.post(`${gateway}/api/v1/plugins/install`, {
    headers: await buildStudioMutationHeaders(page, gateway),
    data: { projectId: project!.name, spec: '@kb-labs/commit@1.0.0' },
  })
  expect(installByName.status()).toBe(404)
  expect(await installByName.json()).toMatchObject({ ok: false, error: { code: 'KB_PROJECT_UNKNOWN' } })
})

test('Marketplace panel follows the catalog and project @S-362.7', async ({ page }) => {
  await open(page)
  const link = (name: string) => catalogLink(page, name)
  await page.getByPlaceholder('Search packages').fill('commit')
  await link('Discover').click()
  await expect(link('Discover')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByPlaceholder('Search packages')).toHaveValue('commit')
  await link('Installed').click()
  await kindFilter(page, 'Adapters')
  await expect(page.getByRole('heading', { name: 'Platform adapters' })).toBeVisible()
  await kindFilter(page, 'Plugins')
  await expect(page.getByRole('heading', { name: /^(Project plugins|Platform plugins|Plugins)$/ }).first()).toBeVisible()
  await discover(page, '@kb-labs/commit', 'Available on this installation')
  await page.getByRole('main').getByRole('link', { name: 'Commit Generator' }).click()
  await expect(link('Commit Generator')).toHaveCount(1)
  await link('Installed').click()
  await link('Commit Generator').click()
  await expect(page.getByRole('heading', { name: 'Commit Generator' })).toBeVisible()
  await expect(link('Commit Generator')).toHaveCount(1)
  await link('Installed').click()
  await select(page, projectB!)
  await expect(link('Commit Generator')).toHaveCount(0)
})
