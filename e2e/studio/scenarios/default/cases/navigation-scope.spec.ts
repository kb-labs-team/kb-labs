import { test, expect } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1'
const local = (process.env.KB_ACCESS_MODE ?? 'local') === 'local'

test.skip(!enabled || !local, 'Enabled in the local fresh-host journey')

test('personal settings and profile navigation @S-362.1', async ({ page }) => {
  await page.goto(`${gateway}/`)
  await page.getByRole('menuitem', { name: /Settings$/ }).click()
  await expect(page.getByRole('heading', { name: 'Appearance', exact: true })).toBeVisible()
  for (const name of ['Appearance', 'Navigation', 'Data & Privacy', 'Experimental']) {
    await expect(page.getByRole('menuitem', { name, exact: true })).toBeVisible()
  }
  await page.getByRole('button', { name: /local-admin/i }).click()
  const profileMenu = page.locator('.ant-dropdown:visible').getByRole('menu')
  await expect(profileMenu.getByRole('menuitem', { name: 'Settings', exact: true })).toBeVisible()
  for (const name of ['Logout', 'Account', 'Profile']) {
    await expect(page.getByRole('menuitem', { name, exact: true })).toHaveCount(0)
  }
  await profileMenu.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL(/\/settings(?:\/.*)?$/)
})

test('administration diagnostics preserve the workspace @S-362.2', async ({ page }) => {
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  const projectName = process.env.KB_STUDIO_PROJECT_NAME
  expect(projectId).toBeTruthy()
  expect(projectName).toBeTruthy()
  await page.goto(`${gateway}/`)
  await page.evaluate(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await page.reload()
  await expect(page.getByRole('button', { name: `Active project: ${projectName}` })).toBeVisible()
  for (const name of ['Dashboard', 'Activity', 'Projects', 'Marketplace', 'Workflows', 'Analytics', 'Observability']) {
    await expect(page.getByRole('menuitem', { name: new RegExp(`${name}$`), exact: false }).first()).toBeVisible()
  }
  await page.getByRole('menuitem', { name: /Observability$/ }).click()
  for (const name of ['Logs', 'Metrics']) {
    await expect(page.getByRole('menuitem', { name: new RegExp(`${name}$`) }).first()).toBeVisible()
  }
  await page.getByRole('menuitem', { name: /Administration$/ }).click()
  for (const name of ['Users', 'Invites']) {
    await expect(page.getByRole('menuitem', { name, exact: true })).toHaveCount(0)
  }
  for (const name of ['State Broker', 'System Events']) {
    await page.getByRole('menuitem', { name, exact: true }).click()
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /Administration$/ })).toHaveAttribute('aria-current', 'page')
    await page.goBack()
    await expect(page).toHaveURL(/\/admin\/platform\/overview$/)
  }
  await page.getByRole('menuitem', { name: 'Home', exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${projectName}` })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('kb-studio-active-project'))).toBe(projectId)
})

test('local user management is unavailable @S-362.3', async ({ page }) => {
  const requests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/\/auth\/(?:users|invites|refresh)(?:\/|$)/i.test(path)) requests.push(path)
  })
  await page.goto(`${gateway}/`)
  await page.getByRole('button', { name: /Search/ }).click()
  const search = page.getByRole('dialog', { name: 'Search Studio' }).getByRole('combobox')
  for (const name of ['Logs', 'Metrics']) {
    await search.fill(name)
    const result = page.getByRole('option', { name: new RegExp(name) }).first()
    await expect(result).toBeVisible()
    await result.click()
    await expect(page).toHaveURL(name === 'Logs' ? /\/observability\/logs$/ : /\/observability\/prometheus-metrics$/)
    await page.getByRole('button', { name: /Search/ }).click()
  }
  for (const name of ['Users', 'Invites']) {
    await search.fill(name)
    await expect(page.getByText(`No results for “${name}”`, { exact: true })).toBeVisible()
  }
  for (const route of ['/admin/users', '/admin/invites']) {
    await page.goto(`${gateway}${route}`)
    await expect(page.getByText(/secured mode/i)).toBeVisible()
    await expect(page).not.toHaveURL(/\/login/)
    await expect(page.getByRole('link', { name: /back/i })).toBeVisible()
  }
  expect(requests).toEqual([])
})

test('platform overview keeps its selection and reports configuration states @S-362.4', async ({ page }) => {
  await page.goto(`${gateway}/`)
  await page.getByRole('menuitem', { name: /Administration$/ }).click()
  await page.getByRole('menuitem', { name: 'Platform overview', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Platform overview', exact: true })).toBeVisible()

  for (const [tab, path] of [
    ['Platform overview', '/admin/platform/overview'],
    ['Adapters', '/admin/platform/adapters'],
    ['Configuration', '/admin/platform/configuration'],
  ]) {
    await page.getByRole('menuitem', { name: tab, exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    await page.reload()
    await expect(page.getByRole('menuitem', { name: tab, exact: true })).toHaveAttribute('aria-current', 'page')
    if (tab === 'Platform overview') {
      await expect(page.getByText('Execution mode', { exact: true })).toBeVisible()
      await expect(page.getByText('Health', { exact: true })).toBeVisible()
      await expect(page.getByText('Configured bindings', { exact: true })).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Gateway checks', exact: true })).toBeVisible()
    } else if (tab === 'Adapters') {
      await expect(page.getByRole('heading', { name: 'Configured bindings', exact: true })).toBeVisible()
    } else {
      await expect(page.getByRole('main').getByRole('button', { name: /save|edit/i })).toHaveCount(0)
    }
  }

  let releaseConfig!: () => void
  const configGate = new Promise<void>(resolve => { releaseConfig = resolve })
  await page.route('**/api/v1/admin/platform/config', async route => {
    await configGate
    await route.fulfill({
      json: {
        ok: true,
        data: {
          schema: 'kb.platform.config/1', ts: new Date().toISOString(),
          adapters: {}, adapterOptions: {}, execution: { mode: 'local' },
          redacted: ['adapterOptions.token'],
        },
      },
    })
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.getByText('Loading platform configuration…', { exact: true })).toBeVisible()
  releaseConfig()
  await expect(page.getByText('Some values were withheld.', { exact: true })).toBeVisible()
  await page.unroute('**/api/v1/admin/platform/config')
  await page.route('**/api/v1/admin/platform/config', route => route.fulfill({ json: { ok: true, data: null } }))
  await page.reload()
  await expect(page.getByText('No platform configuration available.', { exact: false })).toBeVisible()
  await page.unroute('**/api/v1/admin/platform/config')
  await page.route('**/api/v1/admin/platform/config', route => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false }),
  }))
  await page.reload()
  await expect(page.getByText('Failed to load platform configuration', { exact: true })).toBeVisible()
  await page.getByRole('menuitem', { name: /Settings$/ }).click()
  await expect(page.getByRole('heading', { name: 'Appearance', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Configuration', exact: true })).toHaveCount(0)
})

test('API routes can be filtered and viewed without executing them @S-362.5', async ({ page }) => {
  const operations: string[] = []
  page.on('request', request => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) operations.push(request.url())
  })
  await page.goto(`${gateway}/`)
  await page.getByRole('menuitem', { name: /Administration$/ }).click()
  const catalog = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/admin/routes')
  await page.getByRole('menuitem', { name: 'API routes', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'API routes', exact: true })).toBeVisible()
  const response = await catalog
  expect(response.ok()).toBeTruthy()
  const payload = await response.json() as { data: { routes: Array<{ method: string; url: string }> } }
  const route = payload.data.routes.find(item => item.method.split(',').map(method => method.trim()).includes('GET'))
  expect(route, 'The installation must expose a documented GET route').toBeTruthy()
  const path = page.getByPlaceholder('Filter by path')
  await path.fill(route!.url)
  await page.getByText('All methods', { exact: true }).click()
  await page.locator('.ant-select-dropdown:visible').getByText('GET', { exact: true }).click()
  await page.getByText('List', { exact: true }).click()
  await expect(page.getByText(route!.url, { exact: true }).first()).toBeVisible()
  await page.getByText('Tree', { exact: true }).click()
  await expect(page.getByText(route!.url, { exact: true }).first()).toBeVisible()
  await path.fill('/no-such-route-362')
  await expect(page.getByText('No matching routes.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click()
  await expect(path).toHaveValue('')
  await page.getByText('List', { exact: true }).click()
  await expect(page.getByText(route!.url, { exact: true }).first()).toBeVisible()
  expect(operations).toEqual([])
})

test('sidebar keeps project and utilities in reach @S-362.6', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 590 })
  await page.goto(`${gateway}/marketplace`)
  const sidebar = page.locator('aside').first()
  const item = (name: string) => sidebar.getByRole('menuitem', { name: new RegExp(name + '$') }).first()
  await expect(sidebar.getByRole('link', { name: 'Discover' })).toBeVisible()
  expect(await sidebar.evaluate(el => Math.round(el.getBoundingClientRect().bottom))).toBe(590)
  await sidebar.getByRole('button', { name: 'Collapse sidebar' }).click()
  await expect(sidebar.getByRole('link', { name: 'Discover' })).toBeHidden()
  await expect(sidebar.getByRole('button', { name: /^Active project:/ })).toBeVisible()
  await expect(sidebar.getByRole('button', { name: /^Search/ })).toBeVisible()
  await expect(item('Administration')).toBeInViewport()
  await sidebar.getByRole('button', { name: 'Expand sidebar' }).click()
  await expect(sidebar.getByRole('link', { name: 'Help' })).toBeVisible()
  await item('Workflows').click()
  await expect(item('Runs')).toBeVisible()
  await expect(page).toHaveURL(/\/p\/workflows\/runs$/)
  if (await item('Apps').count()) {
    await item('Apps').click()
    await expect(item('Apps')).toHaveAttribute('aria-current', 'page')
    await expect(page).toHaveURL(/\/p\//)
  }
  await expect(item('Settings')).toBeInViewport()
  await expect(sidebar.getByRole('button', { name: /local-admin/i })).toBeInViewport()
})

test('rail restores destinations and follows history @S-362.8', async ({ page }) => {
  await page.goto(`${gateway}/`)
  const item = (name: string) => page.locator('aside').first().getByRole('menuitem', { name, exact: true })
  await item('Activity').click()
  await expect(page).toHaveURL(/\/p\/activity/)
  await item('Workflows').click()
  await item('Jobs').click()
  await expect(page).toHaveURL(/\/p\/workflows\/jobs/)
  await item('Home').click()
  await expect(page).toHaveURL(/\/p\/activity/)
  await expect(item('Activity')).toHaveAttribute('aria-current', 'page')
  await page.goBack()
  await expect(item('Workflows')).toHaveAttribute('aria-current', 'page')
  await page.reload()
  await expect(item('Jobs')).toHaveAttribute('aria-current', 'page')
  await expect(item('Activity')).toHaveCount(0)
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await expect(item('Workflows')).toHaveAttribute('aria-current', 'page')
})

test('local roles live under Administration Access and API tokens under personal Settings @S-362.13', async ({ page }) => {
  const requests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/\/auth\/(?:users|invites|refresh|login)(?:\/|$)/i.test(path)) requests.push(path)
  })

  await page.goto(`${gateway}/`)
  const sidebar = page.locator('aside').first()

  // Administration places Roles inside Access, separate from Diagnostics, with no API tokens / Users / Invites.
  await sidebar.getByRole('menuitem', { name: /Administration$/ }).click()
  await expect(sidebar.getByText('Access', { exact: true })).toBeVisible()
  await expect(sidebar.getByText('Diagnostics', { exact: true })).toBeVisible()
  const accessGroup = sidebar.locator('div').filter({ has: sidebar.getByText('Access', { exact: true }) }).filter({ has: sidebar.getByRole('menuitem', { name: 'Roles', exact: true }) }).last()
  await expect(accessGroup.getByRole('menuitem', { name: 'Roles', exact: true })).toBeVisible()
  const diagnosticsGroup = sidebar.locator('div').filter({ has: sidebar.getByText('Diagnostics', { exact: true }) }).filter({ has: sidebar.getByRole('menuitem', { name: 'State Broker', exact: true }) }).last()
  await expect(diagnosticsGroup.getByRole('menuitem', { name: 'Roles', exact: true })).toHaveCount(0)
  for (const name of ['API tokens', 'Users', 'Invites']) {
    await expect(sidebar.getByRole('menuitem', { name, exact: true })).toHaveCount(0)
  }

  // Navigate to Roles, confirm built-in role is read-only, create and delete a custom role.
  await sidebar.getByRole('menuitem', { name: 'Roles', exact: true }).click()
  await expect(page).toHaveURL(/\/admin\/roles$/)
  await expect(sidebar.getByRole('menuitem', { name: /Administration$/ })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled()

  await page.getByRole('button', { name: /New role/i }).click()
  await page.getByLabel('Role title').fill('Journey S362 Role')
  await page.getByLabel('Role slug').fill('journey-s362-role')
  await page.getByRole('checkbox', { name: /projects:read/i }).check()
  await page.getByRole('button', { name: 'Create role', exact: true }).click()
  await expect(page.getByRole('button', { name: /Journey S362 Role/i })).toBeVisible()

  await page.getByRole('button', { name: 'Delete role', exact: true }).click()
  const confirmDialog = page.getByRole('dialog')
  await confirmDialog.getByRole('button', { name: 'Delete role', exact: true }).click()
  await expect(page.getByRole('button', { name: /Journey S362 Role/i })).toHaveCount(0)

  // Personal Settings places API tokens under Account (without Sessions / Change password in local mode).
  await sidebar.getByRole('menuitem', { name: /Settings$/ }).click()
  for (const name of ['Appearance', 'Navigation', 'Data & Privacy', 'Experimental', 'API tokens']) {
    await expect(sidebar.getByRole('menuitem', { name, exact: true })).toBeVisible()
  }
  await expect(sidebar.getByText('Account', { exact: true })).toBeVisible()
  for (const name of ['Sessions', 'Change password']) {
    await expect(sidebar.getByRole('menuitem', { name, exact: true })).toHaveCount(0)
  }

  await sidebar.getByRole('menuitem', { name: 'API tokens', exact: true }).click()
  await expect(page).toHaveURL(/\/account\/tokens$/)
  await expect(sidebar.getByRole('menuitem', { name: /Settings$/ })).toHaveAttribute('aria-current', 'page')
  await expect(sidebar.getByRole('menuitem', { name: 'Appearance', exact: true })).toBeVisible()
  await expect(sidebar.getByRole('menuitem', { name: 'API tokens', exact: true })).toBeVisible()

  // Profile menu exposes API tokens without Logout, Sessions, or Change password.
  await sidebar.getByRole('button', { name: /local-admin/i }).click()
  const profileMenu = page.locator('.ant-dropdown:visible').getByRole('menu')
  await expect(profileMenu.getByRole('menuitem', { name: 'API tokens', exact: true })).toBeVisible()
  for (const name of ['Logout', 'Sessions', 'Change password']) {
    await expect(profileMenu.getByRole('menuitem', { name, exact: true })).toHaveCount(0)
  }
  await page.keyboard.press('Escape')

  // Mint and revoke a scoped API token cleanly (including confirmation modal).
  await page.getByLabel('Token name').fill('journey-s362-token')
  await page.getByRole('button', { name: /Create token/i }).click()
  await expect(page.getByRole('region', { name: 'New API token' }).getByText(/kbl_pat_/)).toBeVisible()
  const tokenRow = page.locator('li').filter({ hasText: 'journey-s362-token' }).first()
  await tokenRow.getByRole('button', { name: 'Revoke', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click()
  await expect(tokenRow.getByText('Revoked', { exact: true })).toBeVisible()

  expect(requests).toEqual([])
})

test('scoped API tokens support role snapshot and explicit permissions in Studio @S-103.10', async ({ page }) => {
  await page.goto(`${gateway}/account/tokens`)
  await expect(page.getByRole('heading', { name: 'API tokens', exact: true })).toBeVisible()
  const scopeSelect = page.getByRole('combobox', { name: 'Permissions' })
  await scopeSelect.click()
  const scopeDropdown = page.locator('.ant-select-dropdown:visible')
  for (const label of ['By role', 'Custom permissions', 'Full access']) {
    await expect(scopeDropdown.locator('.ant-select-item-option').filter({ hasText: label })).toBeVisible()
  }
  await page.keyboard.press('Escape')

  // Create a role-scoped token (default By role -> role:viewer) and confirm metadata + revocation.
  await page.getByLabel('Token name').fill('journey-s103-role-token')
  await page.getByRole('button', { name: 'Create token', exact: true }).click()
  await expect(page.getByRole('region', { name: 'New API token' }).getByText(/kbl_pat_/)).toBeVisible()
  const roleRow = page.locator('li').filter({ hasText: 'journey-s103-role-token' }).first()
  await expect(roleRow.getByText('role:viewer', { exact: true })).toBeVisible()
  await expect(roleRow.getByText('MCP', { exact: true })).toBeVisible()
  await roleRow.getByRole('button', { name: 'Revoke', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click()
  await expect(roleRow.getByText('Revoked', { exact: true })).toBeVisible()

  // Switch to Custom permissions via combobox, filter virtualized dropdown for projects:read, create and revoke cleanly.
  await scopeSelect.click()
  await page.locator('.ant-select-dropdown:visible').locator('.ant-select-item-option').filter({ hasText: 'Custom permissions' }).click()
  const permsInput = page.locator('#api-token-permissions')
  await permsInput.click()
  await permsInput.fill('projects:read')
  await page.locator('.ant-select-dropdown:visible').locator('.ant-select-item-option').filter({ hasText: 'projects:read' }).first().click()
  await page.keyboard.press('Escape')
  await page.getByLabel('Token name').fill('journey-s103-custom-token')
  await page.getByRole('button', { name: 'Create token', exact: true }).click()
  await expect(page.getByRole('region', { name: 'New API token' }).getByText(/kbl_pat_/)).toBeVisible()
  const customRow = page.locator('li').filter({ hasText: 'journey-s103-custom-token' }).first()
  await expect(customRow.getByText('1 perms', { exact: true })).toBeVisible()
  await customRow.getByRole('button', { name: 'Revoke', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click()
  await expect(customRow.getByText('Revoked', { exact: true })).toBeVisible()
})
