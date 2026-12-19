import { test, expect } from '@playwright/test'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { runKbCommand } from '../../../kb-command'
import { errorCatalog } from '@kb-labs/core-platform/error-envelope'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')

const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1'
const mode = process.env.KB_ACCESS_MODE ?? 'local'
const projectId = process.env.KB_STUDIO_PROJECT_ID
const projectName = process.env.KB_STUDIO_PROJECT_NAME
const analyticsPersistenceNotice = errorCatalog.codes.find(({ code }) => code === 'KB_ANALYTICS_PERSISTENCE_VOLATILE')

async function signIn(page: import('@playwright/test').Page, email: string, password: string) {
  await page.goto(`${GATEWAY}/`)
  await expect(page).toHaveURL(/\/login$/)
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  await expect(page).toHaveURL(`${GATEWAY}/`)
}

test('Studio lists and loads the selected project’s Commit contribution @S-123.2', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the project registered by the fresh-install journey').toBeTruthy()
  const projectBName = process.env.KB_STUDIO_PROJECT_B_NAME
  const projectAName = process.env.KB_STUDIO_PROJECT_A_NAME
  const projectBId = process.env.KB_STUDIO_PROJECT_B_ID
  expect(projectAName, 'KB_STUDIO_PROJECT_A_NAME must come from real fixture setup').toBeTruthy()
  expect(projectBName, 'KB_STUDIO_PROJECT_B_NAME must come from real fixture setup').toBeTruthy()
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must come from real fixture setup').toBeTruthy()
  const registryRequests: string[] = []
  page.on('request', request => {
    const { pathname } = new URL(request.url())
    if (pathname.endsWith('/studio/registry')) { registryRequests.push(pathname) }
  })
  await openAdminStudio(page)
  const activeProject = page.getByRole('button', { name: /Active project:/ })
  await activeProject.click()
  await page.getByRole('menuitem', { name: projectAName!, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Apps', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Commit', exact: true })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'Agent', exact: true })).toBeVisible()
  await activeProject.click()
  await page.getByRole('menuitem', { name: projectBName!, exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${projectBName!}` })).toBeVisible()
  const widget = page.waitForResponse(response => new URL(response.url()).pathname ===
    projectServicePath(projectBId!, 'rest', 'plugins/@kb-labs/commit/widgets/remoteEntry.js'))
  await page.getByRole('menuitem', { name: 'Commit', exact: true }).click()
  expect((await widget).ok()).toBe(true)
  await expect(page.getByRole('tab', { name: 'Commit Plan', exact: true })).toBeVisible()
  await activeProject.click()
  await page.getByRole('menuitem', { name: projectAName!, exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Commit', exact: true })).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Commit Plan', exact: true })).toHaveCount(0)
  expect(registryRequests).toContain(projectServicePath(projectBId!, 'rest', 'studio/registry'))
  expect(registryRequests).not.toContain('/api/v1/studio/registry')
})

async function openAdminStudio(page: import('@playwright/test').Page) {
  await page.goto(`${GATEWAY}/`)
  if (mode === 'secured') {
    await signIn(page, process.env.KB_STUDIO_ADMIN_EMAIL!, process.env.KB_STUDIO_ADMIN_PASSWORD!)
  }
}

test('local Studio opens Dashboard @S-020.1 @S-125.1', async ({ page }) => {
  test.skip(!enabled || mode !== 'local', 'Enabled in the local fresh-host journey')
  await page.goto(`${GATEWAY}/`)
  await expect(page).not.toHaveURL(/\/login$/)
  await expect(page.getByRole('heading', { name: 'Intelligence Dashboard', exact: true })).toBeVisible()
  for (const item of ['Dashboard', 'Projects', 'Workflows', 'Marketplace', 'Observability']) {
    await expect(page.getByRole('menuitem', { name: new RegExp(`${item}$`) })).toBeVisible()
  }
})

test('secured anonymous browser receives 401 and login form @S-020.2', async ({ page }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  expect(await page.context().cookies(GATEWAY)).toEqual([])
  const anonymousMe = page.waitForResponse(response => response.url() === `${GATEWAY}/api/auth/me`)
  await page.goto(`${GATEWAY}/`)
  expect((await anonymousMe).status()).toBe(401)
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect(page.getByLabel('Password')).toBeVisible()
})

test('secured login has no human signup and registration stays machine-authenticated @S-104.6', async ({ page, request }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  await page.goto(`${GATEWAY}/login`)
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect(page.getByLabel('Password')).toBeVisible()
  await expect(page.getByRole('link', { name: /sign up|create account|register/i })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /sign up|create account|register/i })).toHaveCount(0)

  const response = await request.post(`${GATEWAY}/auth/register`, {
    data: { name: 'new-member', email: 'new-member@example.test', password: 'HumanPass123!' },
  })
  expect(response.status()).toBe(401)
  expect(await response.json()).toMatchObject({
    ok: false,
    error: {
      code: 'KB_AUTH_REQUIRED',
      message: 'Authentication is required.',
      hint: `Run "kb auth login --gateway-url ${GATEWAY} --email <email>" and enter your password at the prompt, or provide it with --password-stdin.`,
    },
  })
})

test('secured admin login opens Dashboard @S-020.3 @S-125.3', async ({ page }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  await signIn(page, process.env.KB_STUDIO_ADMIN_EMAIL!, process.env.KB_STUDIO_ADMIN_PASSWORD!)
  await expect(page.getByRole('heading', { name: 'Intelligence Dashboard', exact: true })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /Projects$/ })).toBeVisible()
  await expect(page.getByRole('button', { name: `Profile menu: ${process.env.KB_STUDIO_ADMIN_EMAIL!}` })).toBeVisible()
  await expect(page.getByRole('button', { name: `Active project: ${projectName!}` })).toBeVisible()
})

test('incorrect secured password keeps login visible @S-020.4', async ({ page }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  await page.goto(`${GATEWAY}/`)
  await expect(page).toHaveURL(/\/login$/)
  await page.getByLabel('Email').fill(process.env.KB_STUDIO_ADMIN_EMAIL!)
  await page.getByLabel('Password').fill('incorrect-journey-password')
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  await expect(page.getByText('Invalid credentials', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/login$/)
})

test('secured refresh restores the dashboard session @S-020.5', async ({ page }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  await signIn(page, process.env.KB_STUDIO_ADMIN_EMAIL!, process.env.KB_STUDIO_ADMIN_PASSWORD!)
  await page.reload()
  await expect(page.getByRole('button', { name: `Profile menu: ${process.env.KB_STUDIO_ADMIN_EMAIL!}` })).toBeVisible()
  await expect(page.getByText('healthy', { exact: true })).toBeVisible()
})

test('Studio navigation opens first-tier pages @S-020.6 @S-125.2', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  expect(projectName, 'KB_STUDIO_PROJECT_NAME must identify the registered project').toBeTruthy()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId)
  await openAdminStudio(page)
  for (const [route, heading] of [
    ['/projects', 'Projects'],
    ['/p/workflows/definitions', 'Workflow Definitions'],
    ['/marketplace', 'Marketplace'],
    ['/p/analytics/overview', 'Analytics Overview'],
    ['/observability/logs', 'Logs'],
  ]) {
    await page.goto(`${GATEWAY}${route}`)
    await expect(page.getByRole('heading', { name: heading, exact: true }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: `Active project: ${projectName!}` })).toBeVisible()
  }
})

test('Studio filters the installed plugin failure record @S-270.4', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-host journey hook')
  const pluginId = process.env.KB_STUDIO_LOG_PLUGIN_ID
  const executionId = process.env.KB_STUDIO_LOG_EXECUTION_ID
  const correlationId = process.env.KB_STUDIO_LOG_CORRELATION_ID
  const runId = process.env.KB_STUDIO_LOG_RUN_ID
  const message = process.env.KB_STUDIO_LOG_MESSAGE
  expect(pluginId, 'The installed Journey must pass the real plugin ID').toBeTruthy()
  expect(executionId, 'The installed Journey must pass the real execution ID').toBeTruthy()
  expect(correlationId, 'The installed Journey must pass the real correlation ID').toBeTruthy()
  expect(message, 'The installed Journey must pass the real log message').toBeTruthy()
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId)
  await openAdminStudio(page)

  const query = new URLSearchParams({
    mode: 'history',
    projectId: projectId!,
    executionId: executionId!,
    ...(runId ? { runId } : {}),
  })
  const initialQuery = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname.endsWith('/rest/logs')
      && url.searchParams.get('executionId') === executionId
      && url.searchParams.get('runId') === (runId || null)
  })
  await page.goto(`${GATEWAY}/observability/logs?${query}`)
  await initialQuery
  await expect(page.getByRole('heading', { name: 'Logs', exact: true })).toBeVisible()

  const filteredQuery = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname.endsWith('/rest/logs')
      && url.searchParams.get('plugin') === pluginId
      && url.searchParams.get('executionId') === executionId
      && url.searchParams.get('runId') === (runId || null)
      && url.searchParams.get('level') === 'error'
  })
  await page.locator('.ant-select').filter({ has: page.getByText('Levels', { exact: true }) }).click()
  await page.locator('.ant-select-dropdown:visible').getByText('Error', { exact: true }).click()
  await page.keyboard.press('Escape')
  await page.locator('.ant-select').filter({ has: page.getByText('Plugin', { exact: true }) }).click()
  await page.locator('.ant-select-dropdown:visible').getByText(pluginId!, { exact: true }).click()

  const response = await filteredQuery
  expect(response.ok()).toBe(true)
  await expect(page.locator('.ant-segmented-item-selected').filter({ hasText: 'History' })).toBeVisible()
  const matchingRow = page.getByRole('button').filter({ hasText: message! }).first()
  await expect(matchingRow).toBeVisible()
  await matchingRow.click()
  await expect(page.getByText(correlationId!, { exact: false }).last()).toBeVisible()
  await expect(page.getByText(executionId!, { exact: false }).last()).toBeVisible()
  if (runId) {
    await expect(page.getByText(runId, { exact: false }).last()).toBeVisible()
  }
})

test('fresh-host analytics uses durable default history @S-121.6', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  expect(analyticsPersistenceNotice).toBeDefined()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId)
  await openAdminStudio(page)

  const statsResponse = page.waitForResponse(response => response.url().includes('/plugins/analytics/overview'))
  await page.getByRole('menuitem', { name: 'Apps', exact: true }).click()
  const analyticsItem = page.getByRole('menu', { name: 'Apps' }).getByRole('menuitem', { name: 'Analytics', exact: true })
  await expect(analyticsItem).toBeVisible()
  if ((await analyticsItem.getAttribute('aria-expanded')) === 'false') {
    await analyticsItem.click()
  }
  await page.getByRole('menuitem', { name: 'Overview', exact: true }).click()
  const stats = await (await statsResponse).json()
  expect(stats.data.stats.totalEvents).toEqual(expect.any(Number))
  expect(stats.data.stats.persistence).toEqual({ kind: 'durable' })
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()
  await expect(page.getByText('Total Events', { exact: true })).toBeVisible()
  await expect(page.getByText(analyticsPersistenceNotice!.message, { exact: true })).toHaveCount(0)
  await expect(page.getByText(analyticsPersistenceNotice!.hint, { exact: true })).toHaveCount(0)
})

test('secured logout returns to login @S-020.7', async ({ page }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  await signIn(page, process.env.KB_STUDIO_ADMIN_EMAIL!, process.env.KB_STUDIO_ADMIN_PASSWORD!)
  await page.getByRole('button', { name: new RegExp(process.env.KB_STUDIO_ADMIN_EMAIL!, 'i') }).click()
  await page.getByRole('menuitem', { name: 'Logout', exact: true }).click()
  await expect(page).toHaveURL(/\/login$/)
  await page.goto(`${GATEWAY}/`)
  await expect(page).toHaveURL(/\/login$/)
})

test('member lacks user administration navigation @S-108.1', async ({ browser }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  const context = await browser.newContext()
  const memberPage = await context.newPage()
  await signIn(memberPage, process.env.KB_STUDIO_MEMBER_EMAIL!, process.env.KB_STUDIO_MEMBER_PASSWORD!)
  await expect(memberPage.getByRole('menuitem', { name: /Settings$/ })).toBeVisible()
  await memberPage.getByRole('menuitem', { name: /Settings$/ }).click()
  await expect(memberPage).toHaveURL(/\/settings$/)
  await expect(memberPage.getByRole('heading', { name: 'Appearance', exact: true })).toBeVisible()
  await expect(memberPage.getByRole('menuitem', { name: /Administration$/ })).toHaveCount(0)
  await expect(memberPage.getByRole('menuitem', { name: /Users$/ })).toHaveCount(0)
  await expect(memberPage.getByRole('menuitem', { name: /Invites$/ })).toHaveCount(0)
  const platformRequests: string[] = []
  memberPage.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/\/api\/v1\/admin\/(?:platform\/config|routes)(?:\/|$)/.test(path)) platformRequests.push(path)
  })
  for (const route of ['/admin/platform/configuration', '/admin/api-routes']) {
    await memberPage.goto(`${GATEWAY}${route}`)
    await expect(memberPage.getByTestId('forbidden-page')).toBeVisible()
    await expect(memberPage.getByText('You do not have permission to view this page.')).toBeVisible()
  }
  expect(platformRequests).toEqual([])
  for (const route of ['/api/v1/admin/platform/config', '/api/v1/admin/routes']) {
    const response = await memberPage.request.get(`${GATEWAY}${route}`)
    expect([401, 403]).toContain(response.status())
  }
  await context.close()
})

test('member cannot open user or invite administration @S-108.2', async ({ browser }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  const context = await browser.newContext()
  const memberPage = await context.newPage()
  await signIn(memberPage, process.env.KB_STUDIO_MEMBER_EMAIL!, process.env.KB_STUDIO_MEMBER_PASSWORD!)
  for (const route of ['/admin/users', '/admin/invites']) {
    await memberPage.goto(`${GATEWAY}${route}`)
    await expect(memberPage.getByTestId('forbidden-page')).toBeVisible()
    await expect(memberPage.getByText('403 — Forbidden')).toBeVisible()
    await expect(memberPage.getByText('You do not have permission to view this page.')).toBeVisible()
  }
  await context.close()
})

test('member retains project access @S-108.3', async ({ browser }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  const context = await browser.newContext()
  const memberPage = await context.newPage()
  await signIn(memberPage, process.env.KB_STUDIO_MEMBER_EMAIL!, process.env.KB_STUDIO_MEMBER_PASSWORD!)
  await memberPage.goto(`${GATEWAY}/projects`)
  await expect(memberPage.getByText(projectName!, { exact: true })).toBeVisible()
  await context.close()
})

async function assertSelectedProjectDashboard(page: import('@playwright/test').Page) {
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  expect(projectName, 'KB_STUDIO_PROJECT_NAME must identify the registered project').toBeTruthy()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId)
  await openAdminStudio(page)
  await expect(page.getByRole('button', { name: `Active project: ${projectName!}` })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Intelligence Dashboard', exact: true })).toBeVisible()
  await expect(page.getByText('Real-time platform observability and performance analytics', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toHaveCount(0)
  await expect(page.getByText('Gateway health', { exact: true })).toHaveCount(0)
  await expect(page.getByText('healthy', { exact: true })).toBeVisible()
  await expect(page.getByText(/project activity|recent runs/i)).toHaveCount(0)
}

test('local selected project keeps dashboard platform scoped @S-120.2', async ({ page }) => {
  test.skip(!enabled || mode !== 'local', 'Enabled in the local fresh-host journey')
  await assertSelectedProjectDashboard(page)
})

test('Studio-only profile selects a registered project from the dashboard @S-348.4', async ({ page }) => {
  test.skip(process.env.KB_STUDIO_COMPONENT_SELECTION_PROFILE !== 'studio-only',
    'Enabled for the installed Studio-only component profile')
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  const projectName = process.env.KB_STUDIO_PROJECT_NAME
  const otherProjectId = process.env.KB_STUDIO_OTHER_PROJECT_ID
  expect(projectId, 'the installed project ID must be provided').toBeTruthy()
  expect(projectName, 'the installed project name must be provided').toBeTruthy()
  expect(otherProjectId, 'a second registered project must make project selection observable').toBeTruthy()
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), otherProjectId!)
  await page.goto(`${GATEWAY}/`)
  const selector = page.getByRole('button', { name: /Active project:/ })
  await expect(selector).toBeVisible()
  await selector.click()
  await page.getByRole('menuitem', { name: projectName!, exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${projectName!}` })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Intelligence Dashboard', exact: true })).toBeVisible()
  await expect(page.getByText('healthy', { exact: true })).toBeVisible()
})

test('secured selected project keeps dashboard platform scoped @S-120.4', async ({ page }) => {
  test.skip(!enabled || mode !== 'secured', 'Enabled in the secured fresh-host journey')
  await assertSelectedProjectDashboard(page)
})

test('dashboard explains degraded and not-ready gateway states @S-120.5', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  let ready = true
  await page.route('**/api/observability/health', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ok: true,
      data: {
        schema: 'kb.observability/1',
        contractVersion: '1.0.0',
        serviceId: 'gateway',
        instanceId: 'gateway-fixture',
        status: 'degraded',
        state: 'partial_observability',
        observedAt: new Date().toISOString(),
        uptimeSec: 60,
        metricsEndpoint: '/metrics',
        logsSource: 'gateway',
        capabilities: [],
        checks: [{ id: 'fixture-store', status: 'error', message: 'fixture storage unavailable' }],
      },
    }),
  }))
  await page.route('**/api/ready', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ok: true,
      data: ready ? { ready: true } : { ready: false, reason: 'fixture maintenance' },
    }),
  }))
  await openAdminStudio(page)
  await expect(page.getByText('Gateway degraded', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Details' }).click()
  await expect(page.getByText('fixture-store', { exact: true })).toBeVisible()
  await expect(page.getByText('fixture storage unavailable', { exact: false })).toBeVisible()
  await expect(page.getByTitle('Retry')).toBeVisible()
  await expect(page.getByText('Gateway is ready.', { exact: true })).toBeVisible()

  ready = false
  await page.reload()
  await expect(page.getByText('Gateway unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('Not ready at /api/ready', { exact: false })).toBeVisible()
  await expect(page.getByText('fixture maintenance', { exact: true })).toBeVisible()
  await expect(page.getByText('Gateway is running but not ready.', { exact: true })).toBeVisible()
})

test('notifications show empty and error log states @S-120.6', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId)
  let sendError = false
  await page.route('**/logs/stream**', route => {
    const event = sendError
      ? `event: log\ndata: ${JSON.stringify({
        id: 'fixture-log-1206',
        time: new Date().toISOString(),
        level: 'error',
        msg: 'fixture notification failure',
        plugin: '@kb-labs/workflow',
        executionId: '0123456789abcdef',
      })}\n\n`
      : ''
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      body: event,
    })
  })
  await openAdminStudio(page)
  const bell = page.locator('button').filter({ has: page.locator('svg.lucide-bell') })
  await bell.click()
  await expect(page.getByText('No critical logs', { exact: true })).toBeVisible()

  sendError = true
  await page.reload()
  await bell.click()
  await expect(page.getByText('ERROR', { exact: true })).toBeVisible()
  await expect(page.getByText('fixture notification failure', { exact: true })).toBeVisible()
  await expect(page.getByText('@kb-labs/workflow', { exact: true })).toBeVisible()
  await expect(page.getByText('exec: 01234567', { exact: true })).toBeVisible()
  await page.getByText('fixture notification failure', { exact: true }).click()
  await expect(page).toHaveURL(/\/observability\/logs\/fixture-log-1206$/)
})

test('project selector scopes data and restores the active project @S-046.1 @S-046.2 @S-046.3 @S-196.5', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project A').toBeTruthy()
  const projectBId = process.env.KB_STUDIO_PROJECT_B_ID
  const projectAName = process.env.KB_STUDIO_PROJECT_A_NAME
  const projectBName = process.env.KB_STUDIO_PROJECT_B_NAME
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must identify the registered project B').toBeTruthy()
  expect(projectAName, 'KB_STUDIO_PROJECT_A_NAME must come from real fixture setup').toBeTruthy()
  expect(projectBName, 'KB_STUDIO_PROJECT_B_NAME must come from real fixture setup').toBeTruthy()
  const registryRequests: string[] = []
  page.on('request', request => {
    const { pathname } = new URL(request.url())
    if (request.method() === 'GET' && pathname.endsWith('/rest/studio/registry')) registryRequests.push(pathname)
  })
  await openAdminStudio(page)
  const activeProject = page.getByRole('button', { name: /Active project:/ })
  await activeProject.click()
  await page.getByRole('menuitem', { name: projectAName!, exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${projectAName!}` })).toBeVisible()
  await page.goto(`${GATEWAY}/marketplace`)
  const pluginsSection = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Plugins', exact: true }) })
  await expect(pluginsSection.getByRole('heading', { name: 'Plugins', exact: true })).toBeVisible()
  await expect(pluginsSection.getByTitle('@kb-labs/agents', { exact: true })).toBeVisible()
  await expect(pluginsSection.getByTitle('@kb-labs/commit', { exact: true })).toHaveCount(0)
  await expect(pluginsSection.getByRole('article')).toHaveCount(1)
  await expect(pluginsSection.getByText(/workflow/i)).toHaveCount(0)
  await expect(page.getByText(/adapter settings/i)).toHaveCount(0)
  await activeProject.click()
  await page.getByRole('menuitem', { name: projectBName!, exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${projectBName!}` })).toBeVisible()
  await page.goto(`${GATEWAY}/marketplace`)
  await expect(pluginsSection.getByRole('heading', { name: 'Plugins', exact: true })).toBeVisible()
  await expect(pluginsSection.getByTitle('@kb-labs/agents', { exact: true })).toBeVisible()
  await expect(pluginsSection.getByTitle('@kb-labs/commit', { exact: true })).toBeVisible()
  await expect(pluginsSection.getByRole('article')).toHaveCount(2)
  await expect(pluginsSection.getByText(/workflow/i)).toHaveCount(0)
  await expect(page.getByText(/adapter settings/i)).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('kb-studio-active-project'))).toBe(projectBId)

  const projectBRegistry = page.waitForResponse(response => new URL(response.url()).pathname ===
    projectServicePath(projectBId!, 'rest', 'studio/registry'))
  await page.reload()
  await projectBRegistry
  await expect(page.getByRole('button', { name: `Active project: ${projectBName!}` })).toBeVisible()
  await expect(page.getByTitle('@kb-labs/commit', { exact: true })).toBeVisible()
  expect(registryRequests).toContain(projectServicePath(projectBId!, 'rest', 'studio/registry'))

  await page.evaluate(() => localStorage.setItem('kb-studio-active-project', 'stale-project-id'))
  const projectARegistry = page.waitForResponse(response => new URL(response.url()).pathname ===
    projectServicePath(projectId!, 'rest', 'studio/registry'))
  await page.reload()
  await projectARegistry
  await expect(page.getByRole('button', { name: `Active project: ${projectAName!}` })).toBeVisible()
  await expect(page.getByTitle('@kb-labs/commit', { exact: true })).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('kb-studio-active-project'))).toBe(projectId)
  expect(registryRequests).toContain(projectServicePath(projectId!, 'rest', 'studio/registry'))
})

test('Agents WebSocket follows the selected project @S-337.1 @S-337.2 @S-337.3', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify project A').toBeTruthy()
  const projectBId = process.env.KB_STUDIO_PROJECT_B_ID
  const projectAName = process.env.KB_STUDIO_PROJECT_A_NAME
  const projectBName = process.env.KB_STUDIO_PROJECT_B_NAME
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must identify project B').toBeTruthy()
  expect(projectAName, 'KB_STUDIO_PROJECT_A_NAME must identify project A').toBeTruthy()
  expect(projectBName, 'KB_STUDIO_PROJECT_B_NAME must identify project B').toBeTruthy()

  const agentsRestPaths: string[] = []
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname
    if (request.method() === 'GET' && pathname.includes('/plugins/agents/')) agentsRestPaths.push(pathname)
  })
  await page.addInitScript((id) => {
    if (!localStorage.getItem('kb-studio-active-project')) {
      localStorage.setItem('kb-studio-active-project', id)
    }
  }, projectId)
  await openAdminStudio(page)
  const sessionA = await createAgentsSession(page, projectId!, `scope-a-${Date.now()}`)
  const sessionB = await createAgentsSession(page, projectBId!, `scope-b-${Date.now()}`)
  const activeProject = page.getByRole('button', { name: /Active project:/ })
  await activeProject.click()
  await page.getByRole('menuitem', { name: projectAName!, exact: true }).click()

  const { socket: socketA, receivedFrames: framesA } = await openAgentsSessionSocket(page, projectId!, sessionA)
  await expectAgentsSnapshot(framesA, sessionA)
  expect(agentsRestPaths.some(path => path.startsWith(projectServicePath(projectId!, 'rest', 'plugins/agents/')))).toBe(true)
  expect(agentsRestPaths.some(path => path.startsWith('/api/v1/plugins/agents/'))).toBe(false)

  const closedA = socketA.waitForEvent('close')
  await activeProject.click()
  await page.getByRole('menuitem', { name: projectBName!, exact: true }).click()
  await closedA
  const { socket: socketB, receivedFrames: framesB } = await openAgentsSessionSocket(page, projectBId!, sessionB)
  await expectAgentsSnapshot(framesB, sessionB)
  expect(agentsRestPaths.some(path => path.startsWith(projectServicePath(projectBId!, 'rest', 'plugins/agents/')))).toBe(true)
  expect(agentsRestPaths.some(path => path.startsWith('/api/v1/plugins/agents/'))).toBe(false)

  const closedB = socketB.waitForEvent('close')
  await activeProject.click()
  await page.getByRole('menuitem', { name: projectAName!, exact: true }).click()
  await closedB
  const { receivedFrames: framesAAgain } = await openAgentsSessionSocket(page, projectId!, sessionA)
  await expectAgentsSnapshot(framesAAgain, sessionA)
})

async function createAgentsSession(page: import('@playwright/test').Page, selectedProjectId: string, task: string) {
  const response = await page.evaluate(async ({ path, task: sessionTask }) => {
    const result = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'orchestrator', task: sessionTask }),
    })
    return { status: result.status, body: await result.json() }
  }, { path: projectServicePath(selectedProjectId, 'rest', 'plugins/agents/sessions'), task })
  expect(response.status, `Creating an Agents fixture session for ${selectedProjectId}`).toBeLessThan(300)
  const data = response.body?.data ?? response.body
  const session = data?.session ?? data
  expect(session?.id, 'Agents must return a session ID for the fixture').toEqual(expect.any(String))
  return session.id as string
}

async function openAgentsSessionSocket(page: import('@playwright/test').Page, selectedProjectId: string, sessionId: string) {
  const expectedPath = projectServicePath(
    selectedProjectId,
    'rest',
    `ws/plugins/agents/session/${encodeURIComponent(sessionId)}`,
  )
  let receivedFrames: string[] = []
  const socket = page.waitForEvent('websocket', candidate => {
    if (new URL(candidate.url()).pathname !== expectedPath) return false
    receivedFrames = []
    candidate.on('framereceived', ({ payload }) => {
      receivedFrames.push(typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8'))
    })
    return true
  })
  await page.goto(`${GATEWAY}/p/agent?session=${encodeURIComponent(sessionId)}`)
  const opened = await socket
  expect(new URL(opened.url()).pathname).toBe(expectedPath)
  return { socket: opened, receivedFrames }
}

async function expectAgentsSnapshot(receivedFrames: string[], sessionId: string) {
  await expect.poll(() => receivedFrames.some(frame => {
    try {
      const message = JSON.parse(frame)
      return message.type === 'conversation:snapshot' && message.payload?.sessionId === sessionId
    } catch {
      return false
    }
  }), { message: `Agents WebSocket should deliver the ${sessionId} snapshot` }).toBe(true)
}

async function openGreetDefinitions(page: import('@playwright/test').Page) {
  expect(process.env.KB_STUDIO_GREET_WORKFLOW_ID, 'Studio fixture must install greet').toBe('greet')
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId)
  await openAdminStudio(page)
  await page.goto(`${GATEWAY}/p/workflows/definitions`)
  return page.getByRole('row').filter({ hasText: 'greet' })
}

test('greet run form identifies required name @S-022.1', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  const row = await openGreetDefinitions(page)
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Run' }).click()
  await expect(page.getByText('Run Workflow: greet', { exact: true })).toBeVisible()
  await expect(page.getByLabel('name')).toBeVisible()
  await expect(page.getByText('*', { exact: true })).toBeVisible()
})

test('greet run submits Ada and opens a run @S-022.2', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  const row = await openGreetDefinitions(page)
  await row.getByRole('button', { name: 'Run' }).click()
  await page.getByLabel('name').fill('Ada')
  await page.getByRole('button', { name: /Run$/ }).last().click()
  await expect(page).toHaveURL(/\/p\/workflows\/runs\/.+/, { timeout: 30_000 })
  await expect(page.getByRole('heading', { name: 'greet', exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Queued|Pending|Running|Success/i).first()).toBeVisible()
})

test('greet details show Ada input and successful output @S-022.3', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  const row = await openGreetDefinitions(page)
  await row.getByRole('button', { name: 'Run' }).click()
  await page.getByLabel('name').fill('Ada')
  await page.getByRole('button', { name: /Run$/ }).last().click()
  await expect(page).toHaveURL(/\/p\/workflows\/runs\/.+/, { timeout: 30_000 })
  const runId = new URL(page.url()).pathname.split('/').at(-1)!
  await expect(page.getByRole('heading', { name: 'greet', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  await expect(page.getByTitle(runId, { exact: true })).toBeVisible()
  const details = page.getByRole('dialog', { name: 'Run details' })
  const inputs = details.getByLabel('Submitted inputs')
  await expect(inputs.getByText('name:', { exact: true })).toBeVisible()
  await expect(inputs.getByText('Ada', { exact: true })).toBeVisible()
  await details.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByLabel('Run header').getByText('SUCCESS', { exact: true })).toBeVisible({ timeout: 60_000 })
  await page.getByRole('tab', { name: 'Logs', exact: true }).click()
  await expect(page.getByLabel('Logs', { exact: true }).getByText('Ada', { exact: false }).last()).toBeVisible()
})

test('greet keeps form open and creates no run with empty name @S-022.4', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  const row = await openGreetDefinitions(page)
  await row.getByRole('button', { name: 'Run' }).click()
  await expect(page.getByText('Run Workflow: greet', { exact: true })).toBeVisible()
  const runRequests: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && /workflows\/greet\/runs/.test(request.url())) runRequests.push(request.url())
  })
  await page.getByRole('button', { name: /Run$/ }).last().click()
  await expect(page.getByText('Run Workflow: greet', { exact: true })).toBeVisible()
  await expect(page.getByLabel('name')).toBeVisible()
  expect(runRequests).toHaveLength(0)
})

async function openCrons(page: import('@playwright/test').Page) {
  await page.addInitScript((selectedProjectId: string | undefined) => {
    if (selectedProjectId) localStorage.setItem('kb-studio-active-project', selectedProjectId)
  }, projectId)
  await page.goto(`${GATEWAY}/`)
  if (mode === 'secured') {
    await signIn(page, process.env.KB_STUDIO_ADMIN_EMAIL!, process.env.KB_STUDIO_ADMIN_PASSWORD!)
  }
  await page.goto(`${GATEWAY}/p/workflows/crons`)
  await expect(page.getByText('Workflow Crons', { exact: true })).toBeVisible()
}

test('Studio schedules @S-055.1 shows user and read-only plugin crons', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  await openCrons(page)
  const cronId = process.env.KB_STUDIO_CRON_ID!
  const pluginCronIds = (process.env.KB_STUDIO_PROJECT_A_PLUGIN_CRON_IDS ?? '').split(',').filter(Boolean)
  expect(pluginCronIds.length, 'the CLI fixture must provide verified Steward plugin crons').toBeGreaterThan(0)
  const userRow = page.locator(`tr[data-row-key=${JSON.stringify(cronId)}]`)
  await expect(userRow).toBeVisible()
  for (const column of ['Schedule & target', 'Cadence', 'Execution', 'Source & action']) {
    await expect(page.getByRole('columnheader', { name: column, exact: true })).toBeVisible()
  }
  await expect(userRow).toContainText('0 0 * * *')
  await expect(userRow).toContainText('journey-hello')
  await expect(userRow).toContainText('Enabled')
  await expect(userRow.locator('td').nth(2)).toContainText('No run yet')
  await expect(userRow.locator('td').nth(3)).toContainText('Project schedule')
  for (const pluginCronId of pluginCronIds) {
    const pluginRow = page.locator(`tr[data-row-key=${JSON.stringify(pluginCronId)}]`)
    await expect(pluginRow).toBeVisible()
    await expect(pluginRow).toContainText('Read only')
    await expect(pluginRow.locator('td').nth(1)).not.toBeEmpty()
    await expect(pluginRow.locator('td').nth(2)).not.toBeEmpty()
    await expect(pluginRow.locator('td').nth(3)).not.toBeEmpty()
  }
})

test('Studio schedules @S-055.2 toggles a project cron', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  await openCrons(page)
  const cronId = process.env.KB_STUDIO_CRON_ID!
  const row = page.locator(`tr[data-row-key=${JSON.stringify(cronId)}]`)
  await expect(row).toBeVisible()
  // Restore the precondition if an earlier interrupted attempt disabled this fixture.
  const enable = row.getByRole('button', { name: 'Enable' })
  if (await enable.isVisible()) {
    await enable.click()
    await expect(row.getByText('Enabled', { exact: true })).toBeVisible()
  }
  await row.getByRole('button', { name: 'Disable' }).click()
  await expect(row.getByText('Disabled', { exact: true })).toBeVisible()
  const response = await page.request.get(`${GATEWAY}${projectServicePath(projectId!, 'workflow', 'crons')}`)
  expect(response.status()).toBe(200)
  const payload = await response.json() as { data?: { crons?: Array<{ id: string; enabled: boolean }> } }
  expect(payload.data?.crons?.find(cron => cron.id === process.env.KB_STUDIO_CRON_ID)?.enabled).toBe(false)
})

test('Studio schedules @S-055.3 reflects a CLI disable', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  await openCrons(page)
  const cronId = process.env.KB_STUDIO_CRON_ID!
  const kbBin = process.env.KB_STUDIO_KB_BIN
  expect(kbBin, 'KB_STUDIO_KB_BIN must identify the installed journey CLI').toBeTruthy()
  const row = page.locator(`tr[data-row-key=${JSON.stringify(cronId)}]`)
  runKbCommand(['workflow', 'crons', 'enable'], {
    cwd: process.env.KB_STUDIO_CRON_PROJECT_ROOT,
    env: process.env,
    stdio: 'pipe',
  }, kbBin!, [cronId])
  await page.reload()
  await expect(row.getByText('Enabled', { exact: true })).toBeVisible()
  runKbCommand(['workflow', 'crons', 'disable'], {
    cwd: process.env.KB_STUDIO_CRON_PROJECT_ROOT,
    env: process.env,
    stdio: 'pipe',
  }, kbBin!, [cronId])
  await page.reload()
  await expect(row.getByText('Disabled', { exact: true })).toBeVisible()
})

test('Studio schedules @S-055.4 isolates schedules by project', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the fresh-install journey hook')
  await openCrons(page)
  const projectAUserCronIds = (process.env.KB_STUDIO_PROJECT_A_USER_CRON_IDS ?? '').split(',').filter(Boolean)
  const projectAPluginCronIds = (process.env.KB_STUDIO_PROJECT_A_PLUGIN_CRON_IDS ?? '').split(',').filter(Boolean)
  expect(projectAUserCronIds.length, 'Project A user cron IDs must be verified by the CLI').toBeGreaterThan(0)
  expect(projectAPluginCronIds.length, 'Project A plugin cron IDs must be verified by the CLI').toBeGreaterThan(0)
  const projectBCronId = process.env.KB_STUDIO_PROJECT_B_CRON_ID!
  expect((process.env.KB_STUDIO_PROJECT_B_USER_CRON_IDS ?? '').split(',').filter(Boolean))
    .toContain(projectBCronId)
  await page.getByRole('button', { name: /Active project:/ }).click()
  await page.getByRole('menuitem', { name: process.env.KB_STUDIO_PROJECT_B_NAME!, exact: true }).click()
  await expect(page.locator(`tr[data-row-key=${JSON.stringify(projectBCronId)}]`)).toBeVisible()
  for (const cronId of projectAUserCronIds) {
    await expect(page.locator(`tr[data-row-key=${JSON.stringify(cronId)}]`)).toHaveCount(0)
  }
  for (const cronId of projectAPluginCronIds) {
    const row = page.locator(`tr[data-row-key=${JSON.stringify(cronId)}]`)
    await expect(row).toBeVisible()
    await expect(row).toContainText('Read only')
  }
})
