import { test, expect } from '@playwright/test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { runKbCommand, runProcessSync } from '../../../kb-command'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1'
const emptyProjectPhase = process.env.KB_STUDIO_EMPTY_PROJECT_PHASE === '1'
const selectedProjectId = process.env.KB_STUDIO_PROJECT_ID ?? ''
const selectedProjectName = process.env.KB_STUDIO_PROJECT_NAME ?? ''
const accessMode = process.env.KB_ACCESS_MODE ?? 'local'

async function signInIfSecured(page: import('@playwright/test').Page) {
  if (accessMode !== 'secured') return
  const email = process.env.KB_STUDIO_ADMIN_EMAIL
  const password = process.env.KB_STUDIO_ADMIN_PASSWORD
  expect(email, 'KB_STUDIO_ADMIN_EMAIL is required in secured mode').toBeTruthy()
  expect(password, 'KB_STUDIO_ADMIN_PASSWORD is required in secured mode').toBeTruthy()
  await page.goto(`${GATEWAY}/`)
  await expect(page).toHaveURL(/\/login$/)
  await page.getByLabel('Email').fill(email!)
  await page.getByLabel('Password').fill(password!)
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  await expect(page).not.toHaveURL(/\/login$/)
}

test('dashboard opens with the registered selected project @S-120.1', async ({ page }) => {
  test.skip(!enabled || !selectedProjectId || !selectedProjectName || accessMode !== 'local',
    'Runs only with the selected registered project in local mode')
  test.setTimeout(60_000)

  await page.addInitScript((projectId) => {
    localStorage.setItem('kb-studio-active-project', projectId)
  }, selectedProjectId)

  const projectsResponse = await page.request.get(`${GATEWAY}/api/v1/projects`)
  expect(projectsResponse.status()).toBe(200)
  const projects = await projectsResponse.json() as {
    ok?: boolean
    data?: Array<{ id?: string; name?: string }>
  }
  expect(projects.ok).toBe(true)
  expect(projects.data).toContainEqual(expect.objectContaining({
    id: selectedProjectId,
    name: selectedProjectName,
  }))

  const healthResponse = await page.request.get(`${GATEWAY}/api/observability/health`)
  expect(healthResponse.status()).toBe(200)
  expect(await healthResponse.json()).toMatchObject({
    ok: true,
    data: { serviceId: 'gateway', status: 'healthy', checks: expect.any(Array) },
  })
  const readyResponse = await page.request.get(`${GATEWAY}/api/ready`)
  expect(readyResponse.status()).toBe(200)

  await page.goto(`${GATEWAY}/`)
  const projectSelector = page.getByRole('button', { name: `Active project: ${selectedProjectName}` })
  await expect(projectSelector).toBeVisible()
  await projectSelector.hover()
  await expect(page.getByRole('tooltip')).toHaveText(selectedProjectName!)
  await expect(page.getByText('Intelligence Dashboard', { exact: true })).toBeVisible()
  await expect(page.getByText('Real-time platform observability and performance analytics', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toHaveCount(0)
  await expect(page.getByText('Current gateway health and readiness.', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Gateway Process Resources', { exact: true })).toBeVisible()
  await expect(page.getByText('Gateway health', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Plugins', { exact: true }).last()).toBeVisible()
  await expect(page.getByText('Project REST Request History', { exact: true })).toBeVisible()
  await expect(page.locator('button').filter({ has: page.locator('svg.lucide-bell') })).toBeVisible()
  await expect(page.getByRole('button', { name: /local-admin/i })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Search ⌘K', exact: true })).toBeVisible()
  for (const label of ['Dashboard', 'Projects', 'Home', 'Marketplace',
    'Observability', 'Settings']) {
    await expect(page.getByRole('menuitem', { name: new RegExp(`${label}$`, 'i') }).first()).toBeVisible()
  }

  const studioRegistryResponse = await page.request.get(`${GATEWAY}/api/v1/studio/registry`)
  expect(studioRegistryResponse.status()).toBe(200)
  const studioRegistry = await studioRegistryResponse.json() as {
    ok?: boolean
    data?: { schema?: string; schemaVersion?: number; plugins?: unknown[] }
  }
  expect(studioRegistry.ok).toBe(true)
  expect(studioRegistry.data).toMatchObject({ schema: 'kb.studio/2', schemaVersion: 2 })
  expect(Array.isArray(studioRegistry.data?.plugins)).toBe(true)

  const pluginRegistryResponse = await page.request.get(`${GATEWAY}/api/v1/plugins/registry`)
  expect(pluginRegistryResponse.status()).toBe(200)
  const pluginRegistry = await pluginRegistryResponse.json() as {
    ok?: boolean
    data?: { manifests?: unknown[] }
  }
  expect(pluginRegistry.ok).toBe(true)
  expect(Array.isArray(pluginRegistry.data?.manifests)).toBe(true)
  if (pluginRegistry.data!.manifests!.length === 0) {
    await page.getByRole('menuitem', { name: /Marketplace$/i }).click()
    await expect(page.getByText('No packages found', { exact: true })).toBeVisible()
  }
})

test('dashboard resource card reports live Gateway process metrics @S-120.8 @S-020.6', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)

  const healthResponsePromise = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/observability/health',
  )
  await page.goto(`${GATEWAY}/`)
  const healthResponse = await healthResponsePromise
  expect(healthResponse.status()).toBe(200)
  expect(await healthResponse.json()).toMatchObject({
    ok: true,
    data: { serviceId: 'gateway', status: 'healthy', checks: expect.any(Array) },
  })
  const healthBody = await healthResponse.json() as {
    data?: { instanceId?: string; snapshot?: Record<string, number> }
  }
  const resourceSnapshot = healthBody.data?.snapshot
  expect(healthBody.data?.instanceId).toBeTruthy()
  expect(resourceSnapshot).toBeTruthy()
  for (const metric of ['cpuPercent', 'rssBytes', 'heapUsedBytes', 'eventLoopLagMs', 'activeOperations']) {
    expect(Number.isFinite(resourceSnapshot?.[metric]), `${metric} is a real finite Gateway process metric`).toBe(true)
  }
  await expect(page.getByText('Intelligence Dashboard', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toHaveCount(0)
  await expect(page.getByText('Gateway health', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Gateway Process Resources', { exact: true })).toBeVisible()
  await expect(page.getByText(healthBody.data!.instanceId!, { exact: true })).toBeVisible()
  await expect(page.getByText('CPU Usage', { exact: true })).toBeVisible()
  await expect(
    page.locator('dt', { hasText: 'CPU Usage' }).locator('xpath=following-sibling::dd[1]'),
  ).toHaveText(`${resourceSnapshot!.cpuPercent!.toFixed(1)}%`)
  await expect(page.getByText('Heap Used', { exact: true })).toBeVisible()
  await expect(page.getByText('Event Loop Lag', { exact: true })).toBeVisible()
  await expect(page.getByText('Active Operations', { exact: true })).toBeVisible()
  await expect(page.getByText('Project REST Request History', { exact: true })).toBeVisible()
  await expect(page.getByText('Plugins', { exact: true }).last()).toBeVisible()
  await expect(page.getByText('Gateway unavailable', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: /Projects$/ })).toBeVisible()
  const studioRegistryResponse = await page.request.get(`${GATEWAY}/api/v1/studio/registry`)
  expect(studioRegistryResponse.status()).toBe(200)
  const studioRegistry = await studioRegistryResponse.json() as {
    ok?: boolean
    data?: { schema?: string; schemaVersion?: number; plugins?: unknown[] }
  }
  expect(studioRegistry.ok).toBe(true)
  expect(studioRegistry.data).toMatchObject({ schema: 'kb.studio/2', schemaVersion: 2 })
  expect(Array.isArray(studioRegistry.data?.plugins)).toBe(true)

  const pluginRegistryResponse = await page.request.get(`${GATEWAY}/api/v1/plugins/registry`)
  expect(pluginRegistryResponse.status()).toBe(200)
  const pluginRegistry = await pluginRegistryResponse.json() as {
    ok?: boolean
    data?: { manifests?: unknown[] }
  }
  expect(pluginRegistry.ok).toBe(true)
  expect(Array.isArray(pluginRegistry.data?.manifests)).toBe(true)

  await page.getByRole('menuitem', { name: /Projects$/ }).click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible()

  await page.getByRole('menuitem', { name: 'Apps', exact: true }).click()
  const analyticsItem = page.getByRole('menu', { name: 'Apps' }).getByRole('menuitem', { name: 'Analytics', exact: true })
  await expect(analyticsItem).toBeVisible()
  if ((await analyticsItem.getAttribute('aria-expanded')) === 'false') {
    await analyticsItem.click()
  }
  await page.getByRole('menuitem', { name: 'Overview', exact: true }).click()
  await expect(page).toHaveURL(/\/analytics\/overview$/)
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()

  await page.getByRole('menuitem', { name: /Observability$/ }).click()
  await page.getByRole('menuitem', { name: /Logs$/ }).click()
  await expect(page).toHaveURL(/\/observability\/logs$/)
  await expect(page.getByRole('heading', { name: 'Logs', exact: true })).toBeVisible()
})

test('dashboard does not turn missing resource metrics into zeroes @S-120.11', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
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
        observedAt: new Date().toISOString(),
        status: 'healthy',
        uptimeSec: 60,
        metricsEndpoint: '/metrics',
        logsSource: 'gateway',
        capabilities: [],
        checks: [],
      },
    }),
  }))

  await signInIfSecured(page)
  await page.goto(`${GATEWAY}/`)
  await expect(page.getByText('Gateway Process Resources', { exact: true })).toBeVisible()
  await expect(
    page.locator('.ant-card-head-title').getByText('Gateway health', { exact: true }),
  ).toHaveCount(0)
  await expect(page.getByText('Gateway process resource metrics are unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('0 B', { exact: true })).toHaveCount(0)
})

test('dashboard shows plugin inventory and only supplied cumulative history samples @S-120.12', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  await page.route('**/rest/plugins/registry', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, data: { manifests: [] } }),
  }))
  await page.route('**/api/v1/projects/*/rest/observability/metrics/history?*', route => {
    const url = new URL(route.request().url())
    const metric = url.searchParams.get('metric')
    const data = metric === 'requests'
      ? [{ timestamp: 1000, value: 10 }, { timestamp: 2000, value: 20 }]
      : [{ timestamp: 3000, value: 2 }]
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data }),
    })
  })

  await page.goto(`${GATEWAY}/`)
  await expect(page.getByText('Project REST Request History', { exact: true })).toBeVisible()
  await expect(page.getByText('Plugins', { exact: true }).last()).toBeVisible()
  await expect(page.getByText('No plugins discovered', { exact: true })).toBeVisible()
  await expect(page.getByText('Requests (cumulative 20)', { exact: true })).toBeVisible()
  await expect(page.getByText('Errors (cumulative 2)', { exact: true })).toBeVisible()
  await expect(page.getByText('Errors (cumulative 0)', { exact: true })).toHaveCount(0)
})

test('dashboard renders resource values from the live Gateway snapshot @S-120.8', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const responsePromise = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/observability/health',
  )
  await page.goto(`${GATEWAY}/`)
  const response = await responsePromise
  expect(response.status()).toBe(200)
  const body = await response.json() as {
    data?: { instanceId?: string; snapshot?: { cpuPercent?: number } }
  }
  const instanceId = body.data?.instanceId
  const cpuPercent = body.data?.snapshot?.cpuPercent
  expect(instanceId).toBeTruthy()
  expect(Number.isFinite(cpuPercent)).toBe(true)
  await expect(page.getByText('Gateway Process Resources', { exact: true })).toBeVisible()
  await expect(page.getByText(instanceId!, { exact: true })).toBeVisible()
  await expect(
    page.locator('dt', { hasText: 'CPU Usage' }).locator('xpath=following-sibling::dd[1]'),
  ).toHaveText(`${cpuPercent!.toFixed(1)}%`)
})

test('Marketplace distinguishes an unavailable catalog from an empty one @S-120.9', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)

  let catalogAttempts = 0
  await page.route('**/rest/plugins/registry', async (route) => {
    catalogAttempts += 1
    if (catalogAttempts === 1) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable' }) })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: { manifests: [], apiBasePath: '/api/v1', diagnostics: { total: 0, items: [] } } }),
    })
  })

  await page.goto(`${GATEWAY}/`)
  await page.getByRole('menuitem', { name: /Marketplace$/ }).click()
  await page.getByRole('navigation', { name: 'Marketplace navigation' }).getByRole('link', { name: 'Discover', exact: true }).click()
  await expect(page.getByText('Gateway unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('No packages found', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByText('No packages found', { exact: true })).toBeVisible()
  expect(catalogAttempts).toBe(2)
})

test('inspect, register, and safely unregister a project @S-046.4 @S-124.7', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectPath = await mkdtemp(join(tmpdir(), 'studio-project-case-'))
  const projectName = projectPath.split('/').at(-1)!

  try {
    await page.goto(`${GATEWAY}/projects`)
    await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: 'Project', exact: true })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: 'Runtime', exact: true })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: '.kb/', exact: true })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: 'Last used', exact: true })).toBeVisible()

    await page.getByRole('button', { name: /Add project$/ }).click()
    await page.getByText('Connect existing', { exact: true }).click()
    await page.getByLabel('Project folder', { exact: true }).fill(projectPath)
    await page.getByRole('button', { name: 'Connect project', exact: true }).click()
    await expect(page.getByText(`Connected ${projectName}`, { exact: true })).toBeVisible()
    expect(await readdir(projectPath)).toEqual([])
    await expect(page.getByText(projectPath, { exact: true })).toBeVisible()

    const row = page.getByRole('row').filter({ hasText: projectName })
    await row.getByRole('button', { name: /Actions/ }).click()
    await page.getByRole('menuitem', { name: 'Remove', exact: true }).click()
    await page.getByRole('button', { name: 'Unregister', exact: true }).click()
    await expect(page.getByText(`Unregistered ${projectName}; files were not touched.`, { exact: true })).toBeVisible()
    await expect(row).toHaveCount(0)
    expect(await readdir(join(projectPath, '.kb'))).toEqual([])
  } finally {
    await rm(projectPath, { recursive: true, force: true })
  }
})

test('unregister an initialized project without deleting files or runtime state @S-046.5 @S-046.6', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectPath = await mkdtemp(join(tmpdir(), 'studio-initialized-project-case-'))
  const projectName = projectPath.split('/').at(-1)!
  const projectMarker = join(projectPath, '.kb', 'preserve-me.txt')
  const markerContent = 'project configuration remains after unregister\n'
  let runtimeStateDir: string | undefined

  try {
    await mkdir(join(projectPath, '.kb'), { recursive: true })
    writeFileSync(projectMarker, markerContent)
    await page.goto(`${GATEWAY}/projects`)
    await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible()
    await page.getByRole('button', { name: /Add project$/ }).click()
    await page.getByText('Connect existing', { exact: true }).click()
    await page.getByLabel('Project folder', { exact: true }).fill(projectPath)
    await page.getByRole('button', { name: 'Connect project', exact: true }).click()
    await expect(page.getByText(`Connected ${projectName}`, { exact: true })).toBeVisible()
    await expect(page.getByText(projectPath, { exact: true })).toBeVisible()

    const response = await page.request.get(`${GATEWAY}/api/v1/projects`)
    expect(response.status()).toBe(200)
    const payload = await response.json() as { data?: Array<{ id: string; path: string; stateDir: string }> }
    const project = payload.data?.find(entry => entry.path === projectPath)
    expect(project, 'registered project response must expose its runtime state directory').toBeTruthy()
    runtimeStateDir = project!.stateDir
    const stateMarker = join(project!.stateDir, 'studio-journey-state.txt')
    await mkdir(project!.stateDir, { recursive: true })
    writeFileSync(stateMarker, 'runtime state remains after unregister\n')

    const row = page.getByRole('row').filter({ hasText: projectName })
    await row.getByRole('button', { name: /Actions/ }).click()
    await page.getByRole('menuitem', { name: 'Remove', exact: true }).click()
    await page.getByRole('button', { name: 'Unregister', exact: true }).click()
    await expect(page.getByText(`Unregistered ${projectName}; files were not touched.`, { exact: true })).toBeVisible()
    await expect(row).toHaveCount(0)
    expect(readFileSync(projectMarker, 'utf8')).toBe(markerContent)
    expect(readFileSync(stateMarker, 'utf8')).toBe('runtime state remains after unregister\n')
  } finally {
    await rm(projectPath, { recursive: true, force: true })
    if (runtimeStateDir) await rm(runtimeStateDir, { recursive: true, force: true })
  }
})

test('S-121.1: analytics overview summarizes events and adapter usage', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)

  await page.goto(`${GATEWAY}/p/analytics/overview`)
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()
  await expect(page.getByText('Total Events', { exact: true })).toBeVisible()
  await expect(page.getByText('Event Types', { exact: true })).toBeVisible()
  await expect(page.getByText('Sources', { exact: true })).toBeVisible()
  await expect(page.getByText('Actors', { exact: true })).toBeVisible()
  await expect(page.getByText('LLM Usage', { exact: true })).toBeVisible()
  await expect(page.getByRole('main').getByText('Embeddings', { exact: true })).toBeVisible()
  for (const label of ['VectorStore', 'Cache', 'Storage']) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(0)
  }
})

test('unavailable analytics service names its source and recovery command @S-125.5', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await page.route(`**${projectServicePath(projectId!, 'rest', 'plugins/analytics/overview')}`, async (route) => {
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'unavailable' }) })
  })

  await page.goto(`${GATEWAY}/p/analytics/overview`)
  await expect(page.getByText('Analytics source unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('Source: REST API analytics endpoint.', { exact: false })).toBeVisible()
  await expect(page.getByText('kb-create doctor --platform-root <platform-root>', { exact: false })).toBeVisible()
})

test('unavailable gateway keeps Dashboard visible with recovery commands @S-120.7 @S-125.4', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  let ready = false
  await page.route('**/api/observability/health', async (route) => {
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'gateway offline' }) })
  })
  await page.route('**/api/ready', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: ready ? { ready: true } : { ready: false, reason: 'gateway unavailable' } }) })
  })

  await page.goto(`${GATEWAY}/`)
  await expect(page.getByRole('heading', { name: 'Intelligence Dashboard', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toHaveCount(0)
  await expect(page.getByText('Gateway health', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Gateway unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('kb-create status --platform-root <platform-root>', { exact: false }).first()).toBeVisible()
  await expect(page.getByText('kb-create doctor --platform-root <platform-root>', { exact: false }).first()).toBeVisible()
  await expect(page.getByRole('progressbar')).toHaveCount(0)

  ready = true
  await page.reload()
  await expect(page.getByText('Gateway health details unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('Could not load health details from /api/observability/health.', { exact: false })).toBeVisible()
  await expect(page.getByText('Not ready at /api/ready', { exact: false })).toHaveCount(0)
})

test('S-122.2 and S-122.3: failed workflow detail carries its project and run to Logs', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  const previouslySelectedProject = `${projectId}-previous`
  await page.addInitScript((selected) => {
    localStorage.setItem('kb-studio-active-project', selected)
  }, previouslySelectedProject)
  await page.route(`**${projectServicePath(projectId!, 'workflow', 'runs/run-studio-diagnostic')}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        run: {
          id: 'run-studio-diagnostic',
          name: 'studio-diagnostic-fixture',
          version: 1,
          status: 'failed',
          jobs: [{
            id: 'job-diagnostic',
            jobName: 'diagnostics',
            status: 'failed',
            steps: [{ id: 'step-diagnostic', name: 'diagnostic failure', status: 'failed', error: { message: 'STUDIO_DIAGNOSTIC_MARKER' } }],
          }],
        },
      }),
    })
  })

  let previousProjectLogRequests = 0
  await page.route(`**${projectServicePath(previouslySelectedProject, 'rest', 'logs')}**`, async (route) => {
    previousProjectLogRequests += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { logs: [], total: 0 } }) })
  })

  await page.route(`**${projectServicePath(projectId!, 'rest', 'logs')}**`, async (route) => {
    if (route.request().url().includes('/stream')) {
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' })
      return
    }
    const url = new URL(route.request().url())
    const runLogs = [{ id: 'run-log', time: '2026-11-19T10:00:00.000Z', level: 'error', msg: 'RUN_LOG_MARKER', runId: 'run-studio-diagnostic', executionId: 'step-exec-diagnostic' }]
    const from = url.searchParams.get('from')
    const to = url.searchParams.get('to')
    const logs = runLogs.filter(log => (!from || Date.parse(log.time) >= Date.parse(from)) && (!to || Date.parse(log.time) <= Date.parse(to)))
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          logs,
          total: logs.length,
          hasMore: false,
          filters: { runId: 'run-studio-diagnostic' },
          source: 'persistence',
          stats: {},
        },
      }),
    })
  })
  await page.route(`**${projectServicePath(projectId!, 'rest', 'logs/summarize')}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: { summary: { question: 'Summarize this workflow run', timeRange: { from: null, to: null }, total: 1, stats: {} }, aiSummary: 'Run-specific summary', message: null } }),
    })
  })

  await page.goto(`${GATEWAY}/p/workflows/runs/run-studio-diagnostic`)
  const logsLink = page.getByRole('link', { name: 'Inspect run logs', exact: true })
  await expect(logsLink).toBeVisible()
  await expect(logsLink).toHaveAttribute('href', `/observability/logs?projectId=${encodeURIComponent(projectId!)}&runId=run-studio-diagnostic&mode=history`)
  let streamRequested = false
  page.on('request', request => {
    if (request.url().includes(projectServicePath(projectId!, 'rest', 'logs/stream'))) {
      streamRequested = true
    }
  })
  const historyRequest = page.waitForRequest(request => request.url().includes(projectServicePath(projectId!, 'rest', 'logs?')))
  await logsLink.click()
  await expect(page).toHaveURL(new RegExp(`/observability/logs\\?projectId=${encodeURIComponent(projectId!)}&runId=run-studio-diagnostic&mode=history$`))
  const historyUrl = new URL((await historyRequest).url())
  expect(historyUrl.pathname).toContain(projectServicePath(projectId!, 'rest', 'logs'))
  expect(historyUrl.searchParams.get('runId')).toBe('run-studio-diagnostic')
  expect(historyUrl.searchParams.get('from')).toBeNull()
  expect(historyUrl.searchParams.get('to')).toBeNull()
  expect(streamRequested).toBe(false)
  await expect(page.locator('.ant-segmented-item-selected').filter({ hasText: 'History' })).toBeVisible()
  await expect(page.getByText('RUN_LOG_MARKER', { exact: true })).toBeVisible()
  expect(previousProjectLogRequests).toBe(0)

  await page.getByRole('button', { name: /AI Summarize$/ }).click()
  await page.getByPlaceholder(/Ask anything about these logs/).fill('Summarize this workflow run')
  const summarizeRequest = page.waitForRequest(request => request.url().includes(projectServicePath(projectId!, 'rest', 'logs/summarize')))
  await page.getByRole('button', { name: 'Generate Summary', exact: true }).click()
  const summaryBody = (await summarizeRequest).postDataJSON()
  expect(summaryBody.filters.runId).toBe('run-studio-diagnostic')
  expect(summaryBody.timeRange).toBeUndefined()
  await expect(page.getByText('Run-specific summary', { exact: true })).toBeVisible()
})

test('S-122.5: unavailable observability logs name the source and doctor command', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await page.route(`**${projectServicePath(projectId!, 'rest', 'logs')}**`, async (route) => {
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'unavailable' }) })
  })

  await page.goto(`${GATEWAY}/observability/logs?projectId=${encodeURIComponent(projectId!)}&runId=run-studio-diagnostic`)
  await page.getByText('History', { exact: true }).click()
  await expect(page.getByText('Observability logs unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('Source: REST API observability logs.', { exact: false })).toBeVisible()
  await expect(page.getByText('kb-create doctor --platform-root <platform-root>', { exact: false })).toBeVisible()
})

test('install Commit, inspect real changes, generate a plan, and uninstall it @S-123.1 @S-123.2 @S-123.3 @S-123.4 @S-123.5 @S-123.6 @S-251.1', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  const projectRoot = process.env.KB_STUDIO_PROJECT_ROOT
  const kb = process.env.KB_STUDIO_KB_BIN
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  expect(projectRoot, 'KB_STUDIO_PROJECT_ROOT must identify the isolated journey project').toBeTruthy()
  expect(kb, 'KB_STUDIO_KB_BIN must identify the isolated platform CLI').toBeTruthy()
  const processOptions = { cwd: projectRoot!, env: process.env }
  const marker = join(projectRoot!, 'studio-commit-journey.txt')
  const lockFile = join(projectRoot!, '.kb', 'marketplace.lock')

  runProcessSync('git', ['init'], processOptions)
  runProcessSync('git', ['config', 'user.email', 'journey@example.test'], processOptions)
  runProcessSync('git', ['config', 'user.name', 'Studio Journey'], processOptions)
  writeFileSync(marker, 'baseline\n')
  runProcessSync('git', ['add', 'studio-commit-journey.txt'], processOptions)
  runProcessSync('git', ['commit', '-m', 'test: create Studio journey baseline'], processOptions)
  const baselineCommit = runProcessSync('git', ['rev-parse', 'HEAD'], processOptions).trim()
  writeFileSync(marker, 'baseline\nchanged for the deterministic plan\n')

  runKbCommand(['marketplace', 'install', '@kb-labs/commit', '--json'], processOptions, kb!)
  const lock = JSON.parse(readFileSync(lockFile, 'utf8')) as {
    plugins?: Record<string, { version?: string; resolvedPath?: string }>
  }
  const commitPin = lock.plugins?.['@kb-labs/commit']
  const commitVersion = commitPin?.version
  expect(commitVersion, 'marketplace lock must contain the installed Commit version').toBeTruthy()
  const platformRoot = process.env.KB_PLATFORM_ROOT || process.env.KB_JOURNEY_PLATFORM_ROOT
  const kbHome = process.env.KB_HOME
    ?? (platformRoot ? join(platformRoot, 'state', 'home') : join(process.env.HOME ?? '', '.kb'))
  const extensionEntry = join(
    kbHome,
    'store', 'entries', `@kb-labs+commit@${commitVersion!}`,
    'node_modules', '@kb-labs', 'commit', 'dist', 'index.js',
  )
  expect(commitPin?.resolvedPath).toBeUndefined()
  expect(existsSync(extensionEntry), `installed Commit entry should exist at ${extensionEntry}`).toBe(true)

  const installedPluginsResponse = await page.request.get(`${GATEWAY}/api/v1/plugins?projectId=${encodeURIComponent(projectId!)}`)
  expect(installedPluginsResponse.status()).toBe(200)
  const installedPlugins = await installedPluginsResponse.json() as {
    ok?: boolean
    data?: Array<{ id?: string; version?: string }>
  }
  expect(installedPlugins.ok).toBe(true)
  expect(installedPlugins.data?.some(plugin =>
    plugin.id === '@kb-labs/commit' && plugin.version === commitVersion,
  )).toBe(true)

  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId!)
  const projectScopedCommitScopes = page.waitForRequest(request =>
    new URL(request.url()).pathname === projectServicePath(projectId!, 'rest', 'plugins/commit/scopes'),
  )
  const projectScopedCommitStatus = page.waitForRequest(request =>
    new URL(request.url()).pathname === projectServicePath(projectId!, 'rest', 'plugins/commit/git-status'),
  )
  await page.goto(`${GATEWAY}/p/commit`)
  expect(new URL((await projectScopedCommitScopes).url()).pathname).toBe(
    projectServicePath(projectId!, 'rest', 'plugins/commit/scopes'),
  )
  await expect(page.getByRole('tab', { name: 'Commit Plan', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Files', exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Files', exact: true }).click()
  await expect(page.getByText('studio-commit-journey.txt', { exact: true })).toBeVisible()
  expect(new URL((await projectScopedCommitStatus).url()).pathname).toBe(
    projectServicePath(projectId!, 'rest', 'plugins/commit/git-status'),
  )
  await expect(page.getByText('Modified: 1', { exact: true })).toBeVisible()

  await page.getByRole('tab', { name: 'Commit Plan', exact: true }).click()
  const failedGenerate = page.waitForResponse(response => response.url().includes('/api/v1/plugins/commit/generate'))
  await page.getByRole('button', { name: 'Generate plan', exact: true }).click()
  const errorResponse = await failedGenerate
  expect(errorResponse.status()).toBeGreaterThanOrEqual(400)
  const errorEnvelope = await errorResponse.json() as { error?: { code?: string } }
  expect(errorEnvelope.error?.code).toBe('KB_ADAPTER_NOT_CONFIGURED')
  await expect(page.getByText('LLM adapter required', { exact: true })).toBeVisible()
  await expect(page.getByText('kb adapter bind llm @kb-labs/adapters-openai', { exact: false })).toBeVisible()
  expect(runProcessSync('git', ['rev-parse', 'HEAD'], processOptions).trim()).toBe(baselineCommit)

  runKbCommand(['marketplace', 'install', '@kb-labs/e2e-llm-deterministic', '--scope', 'platform', '--json'], processOptions, kb!)
  runKbCommand(['adapter', 'bind', 'llm', '@kb-labs/e2e-llm-deterministic'], processOptions, kb!)
  await page.reload()
  await page.getByRole('button', { name: 'Generate plan', exact: true }).click()
  await expect(page.getByText('use deterministic journey plan', { exact: false })).toBeVisible()
  await expect(page.getByText('studio-commit-journey.txt', { exact: true })).toBeVisible()
  expect(runProcessSync('git', ['rev-parse', 'HEAD'], processOptions).trim()).toBe(baselineCommit)

  runKbCommand(['marketplace', 'uninstall', '@kb-labs/commit', '--json'], processOptions, kb!)
  const afterUninstall = JSON.parse(readFileSync(lockFile, 'utf8')) as { plugins?: Record<string, unknown> }
  expect(afterUninstall.plugins?.['@kb-labs/commit']).toBeUndefined()
  await page.goto(`${GATEWAY}/`)
  await expect(page.getByRole('menuitem', { name: /Commit$/i })).toHaveCount(0)
  const pluginsResponse = await page.request.get(`${GATEWAY}/api/v1/plugins?projectId=${encodeURIComponent(projectId!)}`)
  const plugins = await pluginsResponse.json() as { data?: Array<{ id?: string }> }
  expect(plugins.data?.some(plugin => plugin.id === '@kb-labs/commit' || plugin.id === 'commit')).toBe(false)
  await page.goto(`${GATEWAY}/p/commit`)
  await expect(page.getByRole('tab', { name: 'Commit Plan', exact: true })).toHaveCount(0)
})

test('S-121.2-.5: filter real analytics events and inspect LLM usage by date and model', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectId = process.env.KB_STUDIO_PROJECT_ID!
  expect(projectId).toBeTruthy()
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId)
  const base = `${GATEWAY}${projectServicePath(projectId, 'rest', 'plugins/analytics')}`
  const seedResponse = await page.request.get(`${base}/events?type=llm.completion.completed&limit=10`)
  expect(seedResponse.ok()).toBe(true)
  const seed = await seedResponse.json() as { data: { events: Array<{ source: { product: string } }> } }
  const source = seed.data.events[0]!.source.product
  await page.goto(`${GATEWAY}/p/analytics/events`)
  await expect(page.getByRole('heading', { name: 'Event Log' })).toBeVisible()
  await page.getByRole('combobox', { name: 'Event type' }).click()
  await page.getByRole('option', { name: 'llm.completion.completed', exact: true }).click()
  await page.getByRole('combobox', { name: 'Source' }).click()
  await page.getByRole('option', { name: source, exact: true }).click()
  const rows = page.getByRole('table', { name: 'Events' }).getByRole('row').filter({ has: page.getByRole('cell') })
  await expect(rows.first()).toContainText('llm.completion.completed')
  for (const row of await rows.all()) {
    await expect(row).toContainText('llm.completion.completed')
    await expect(row).toContainText(source)
  }
  await rows.first().getByRole('button', { name: 'llm.completion.completed' }).click()
  await expect(page.getByText('Payload', { exact: true })).toBeVisible()
  await page.goto(`${GATEWAY}/p/analytics/llm`)
  await expect(page.getByRole('heading', { name: 'AI spend' })).toBeVisible()
  await page.getByText('Last 30 days', { exact: true }).click()
  const period = page.waitForResponse(r => r.url().includes('/plugins/analytics/report?') && new URL(r.url()).searchParams.get('days') === '7')
  await page.getByText('Last 7 days', { exact: true }).click()
  const report = (await (await period).json()).data
  expect(report.models.some((row: { model: string }) => row.model === 'e2e-deterministic')).toBe(true)
  await page.getByRole('combobox', { name: 'Model' }).press('ArrowDown')
  const filtered = page.waitForResponse(r => new URL(r.url()).searchParams.get('model') === 'e2e-deterministic')
  await page.getByText('e2e-deterministic', { exact: true }).last().click()
  expect((await (await filtered).json()).data.models).toHaveLength(1)
  await expect(page.getByText('Daily Usage Trend', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Clear model filter' }).click()
})

test('manage a disposable project from Studio @S-124.15 @S-124.16 @S-124.17', async ({ page }) => {
  test.skip(!enabled || emptyProjectPhase, 'Requires a registered project on the installed host')
  await signInIfSecured(page)
  const folder = await mkdtemp(join(tmpdir(), 'studio-control-'))
  const name = folder.split('/').at(-1)!
  let id: string | undefined
  try {
    const response = await page.request.post(`${GATEWAY}/api/v1/projects`, { data: { path: folder, name } })
    expect(response.ok()).toBeTruthy()
    id = (await response.json()).data.id
    await page.goto(`${GATEWAY}/projects`)
    const row = page.getByRole('row').filter({ hasText: name })
    const actions = row.getByRole('button', { name: /Actions/ })
    await actions.click()
    await page.getByRole('menuitem', { name: 'Start', exact: true }).click()
    await expect(row).toContainText('Running', { timeout: 30000 })
    await row.getByRole('button', { name: 'Switch' }).click()
    await expect(row).toContainText('Current')
    await actions.click()
    await page.getByRole('menuitem', { name: 'Rename' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox').fill(name + '-edited')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(row).toContainText(name + '-edited')
    await page.reload()
    await expect(row).toContainText('Current')
    await expect(row).toContainText(name + '-edited')
    await actions.click()
    await page.getByRole('menuitem', { name: 'Restart' }).click()
    await dialog.getByRole('button', { name: 'Restart' }).click()
    await expect(dialog).toBeHidden({ timeout: 30000 })
    await expect(row).toContainText('Running')
    const entry = await page.request.get(`${GATEWAY}/api/v1/projects/${id}`)
    expect((await entry.json()).data).toMatchObject({ id, name: name + '-edited', runtime: { state: 'ready' } })
  } finally {
    if (id) await page.request.delete(`${GATEWAY}/api/v1/projects/${id}`)
    await rm(folder, { recursive: true, force: true })
  }
})
