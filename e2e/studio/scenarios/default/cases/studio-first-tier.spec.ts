import { test, expect } from '@playwright/test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { runKbCommand, runProcessSync } from '../../../kb-command'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1'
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
  await expect(page.getByText(selectedProjectName, { exact: true })).toBeVisible()
  await expect(page.getByText('Intelligence Dashboard', { exact: true })).toBeVisible()
  await expect(page.getByText('Real-time platform observability and performance analytics', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible()
  await expect(page.getByText('Current gateway health and readiness.', { exact: true })).toBeVisible()
  await expect(page.getByText('Gateway health', { exact: true })).toBeVisible()
  await expect(page.getByText('Healthy', { exact: true })).toBeVisible()
  await expect(page.getByText('Gateway is ready.', { exact: true })).toBeVisible()
  await expect(page.locator('button').filter({ has: page.locator('svg.lucide-bell') })).toBeVisible()
  await expect(page.getByText('local-admin', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('Online', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Search ⌘K', exact: true })).toBeVisible()
  for (const label of ['Dashboard', 'Projects', 'Marketplace', 'Analytics',
    'Observability', 'Settings']) {
    await expect(page.getByRole('menuitem', { name: new RegExp(`${label}$`, 'i') }).first()).toBeVisible()
  }
  await page.getByRole('menuitem', { name: /Analytics$/i }).click()
  await expect(page.getByText('Adapters', { exact: true })).toBeVisible()
  await expect(page.getByText('v0.1.0', { exact: true })).toBeVisible()
  await expect(page.getByText('Help', { exact: true })).toBeVisible()

  const studioRegistryResponse = await page.request.get(`${GATEWAY}/api/v1/studio/registry`)
  expect(studioRegistryResponse.status()).toBe(200)
  const studioRegistry = await studioRegistryResponse.json() as {
    ok?: boolean
    data?: { schema?: string; schemaVersion?: number; plugins?: unknown[] }
  }
  expect(studioRegistry.ok).toBe(true)
  expect(studioRegistry.data).toMatchObject({ schema: 'kb.studio/2', schemaVersion: 2 })
  expect(Array.isArray(studioRegistry.data?.plugins)).toBe(true)

  const studioPluginCount = studioRegistry.data!.plugins!.length
  await expect(page.getByText(studioPluginCount > 0 ? 'Connected' : 'Disconnected', { exact: true })).toBeVisible()
  if (studioPluginCount > 0) {
    await expect(page.getByText(`${studioPluginCount} extension${studioPluginCount === 1 ? '' : 's'}`, { exact: true })).toBeVisible()
  }
  await page.getByRole('menuitem', { name: /Marketplace$/i }).click()
  await expect(page).toHaveURL(/\/marketplace$/)
  await expect(page.getByRole('heading', { name: 'Marketplace', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Plugins', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Adapters', exact: true })).toBeVisible()

  const installedPluginsResponse = await page.request.get(`${GATEWAY}/api/v1/plugins`, {
    params: { projectId: selectedProjectId },
  })
  expect(installedPluginsResponse.status()).toBe(200)
  const installedPlugins = await installedPluginsResponse.json() as {
    ok?: boolean
    data?: Array<{ id?: string; version?: string }>
  }
  expect(installedPlugins.ok).toBe(true)
  expect(Array.isArray(installedPlugins.data)).toBe(true)
  if (installedPlugins.data!.length === 0) {
    await expect(page.getByText('No plugins installed', { exact: true })).toBeVisible()
  } else {
    for (const plugin of installedPlugins.data!) {
      expect(plugin.id).toBeTruthy()
      expect(plugin.version).toBeTruthy()
      const row = page.getByRole('row').filter({ hasText: plugin.id! })
      await expect(row).toContainText(plugin.version!)
    }
  }

  const adaptersResponse = await page.request.get(`${GATEWAY}/api/v1/marketplace/packages`, {
    params: { scope: 'platform', kind: 'adapter' },
  })
  expect(adaptersResponse.status()).toBe(200)
  const adapters = await adaptersResponse.json() as {
    entries?: Array<{ id?: string; version?: string }>
    total?: number
  }
  expect(Array.isArray(adapters.entries)).toBe(true)
  if (adapters.entries!.length === 0) {
    await expect(page.getByText('No adapters installed', { exact: true })).toBeVisible()
  } else {
    for (const adapter of adapters.entries!) {
      expect(adapter.id).toBeTruthy()
      expect(adapter.version).toBeTruthy()
      const row = page.getByRole('row').filter({ hasText: adapter.id! })
      await expect(row).toContainText(adapter.version!)
    }
  }
})

test('dashboard frame and Gateway health response @S-120.8 @S-020.6', async ({ page }) => {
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
  await expect(page.getByText('Intelligence Dashboard', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible()
  await expect(page.getByText('Gateway health', { exact: true })).toBeVisible()
  await expect(page.getByText('Healthy', { exact: true })).toBeVisible()
  await expect(page.getByText('Gateway is ready.', { exact: true })).toBeVisible()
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

  await page.getByRole('menuitem', { name: /Analytics$/ }).click()
  await page.getByRole('menuitem', { name: /Overview$/ }).click()
  await expect(page).toHaveURL(/\/analytics\/overview$/)
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()

  await page.getByRole('menuitem', { name: /Observability$/ }).click()
  await page.getByRole('menuitem', { name: /Logs$/ }).click()
  await expect(page).toHaveURL(/\/observability\/logs$/)
  await expect(page.getByRole('heading', { name: 'Logs', exact: true })).toBeVisible()
})

test('Marketplace distinguishes an unavailable catalog from an empty one @S-120.9', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)

  let catalogAttempts = 0
  await page.route('**/api/v1/plugins/registry', async (route) => {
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
  await expect(page).toHaveURL(/\/marketplace$/)
  const unavailableCatalogResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/v1/plugins/registry',
  )
  await page.getByRole('button', { name: 'Browse available plugins', exact: true }).click()
  await expect(page).toHaveURL(/\/marketplace\/catalog$/)
  const failedResponse = await unavailableCatalogResponse
  expect(failedResponse.status()).toBe(503)
  await expect(page.getByText('Marketplace unavailable', { exact: true })).toBeVisible()
  await expect(page.getByText('No extensions found', { exact: true })).toHaveCount(0)
  const recoveredCatalogResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/v1/plugins/registry',
  )
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  const recoveredResponse = await recoveredCatalogResponse
  expect(recoveredResponse.status()).toBe(200)
  const recoveredCatalog = await recoveredResponse.json() as {
    ok?: boolean
    data?: { manifests?: unknown[] }
  }
  expect(recoveredCatalog.ok).toBe(true)
  expect(Array.isArray(recoveredCatalog.data?.manifests)).toBe(true)
  await expect(page.getByText('No extensions found', { exact: true })).toBeVisible()
  expect(catalogAttempts).toBe(2)
})

test('inspect, register, and safely unregister a project @S-046.4 @S-124.7', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectPath = await realpath(await mkdtemp(join(tmpdir(), 'studio-project-case-')))
  const projectName = projectPath.split('/').at(-1)!

  try {
    await page.goto(`${GATEWAY}/projects`)
    await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible()
    await expect(page.getByText('Name', { exact: true })).toBeVisible()
    await expect(page.getByText('Status', { exact: true })).toBeVisible()
    await expect(page.getByText('.kb/', { exact: true })).toBeVisible()
    await expect(page.getByText('Last used', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Add project', exact: true }).click()
    await page.getByRole('button', { name: 'Connect existing', exact: true }).click()
    await page.getByLabel('Project folder').fill(projectPath)
    await page.getByRole('button', { name: 'Connect project', exact: true }).click()
    expect(await readdir(projectPath)).toEqual([])
    await expect(page.getByText(projectPath, { exact: true })).toBeVisible()
    await expect(page.getByText(`Connected ${projectName}`, { exact: true })).toBeVisible()

    const row = page.getByRole('row').filter({ hasText: projectName })
    await row.getByRole('button', { name: 'Remove', exact: true }).click()
    await page.getByRole('button', { name: 'Unregister', exact: true }).click()
    await expect(page.getByText(`Unregistered ${projectName}; files were not touched.`, { exact: true })).toBeVisible()
    await expect(row).toHaveCount(0)
    expect(await readdir(projectPath)).toEqual([])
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
    await page.getByRole('button', { name: 'Add project', exact: true }).click()
    await page.getByLabel('Folder path').fill(projectPath)
    await page.getByRole('button', { name: 'Register', exact: true }).click()
    await expect(page.getByText(projectPath, { exact: true })).toBeVisible()
    await expect(page.getByText(`Registered ${projectPath}`, { exact: true })).toBeVisible()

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
    await row.getByRole('button', { name: 'Remove', exact: true }).click()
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

  await page.goto(`${GATEWAY}/analytics/overview`)
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()
  await expect(page.getByText('Total Events', { exact: true })).toBeVisible()
  await expect(page.getByText('Event Types', { exact: true })).toBeVisible()
  await expect(page.getByText('Sources', { exact: true })).toBeVisible()
  await expect(page.getByText('Actors', { exact: true })).toBeVisible()
  await expect(page.getByText('LLM Usage', { exact: true })).toBeVisible()
  await expect(page.getByText('Embeddings', { exact: true })).toBeVisible()
  await expect(page.getByText('VectorStore', { exact: true })).toBeVisible()
  await expect(page.getByText('Cache', { exact: true })).toBeVisible()
  await expect(page.getByText('Storage', { exact: true })).toBeVisible()
})

test('unavailable analytics service names its source and recovery command @S-125.5', async ({ page }) => {
  test.skip(!enabled, 'Enabled by the installed Studio journey hook')
  await signInIfSecured(page)
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await page.route(`**${projectServicePath(projectId!, 'rest', 'analytics/stats')}`, async (route) => {
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'unavailable' }) })
  })

  await page.goto(`${GATEWAY}/analytics/overview`)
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
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible()
  await expect(page.getByText('Gateway health is unavailable', { exact: true })).toBeVisible()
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
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  const previouslySelectedProject = `${projectId}-previous`
  await page.addInitScript(({ requested, selected }) => {
    localStorage.setItem('kb.workflow.projectId', requested)
    localStorage.setItem('kb-studio-active-project', selected)
  }, { requested: projectId!, selected: previouslySelectedProject })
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
  const streamRequest = page.waitForRequest(request => request.url().includes(projectServicePath(projectId!, 'rest', 'logs/stream')))
  const historyRequest = page.waitForRequest(request => request.url().includes(projectServicePath(projectId!, 'rest', 'logs?')))
  await logsLink.click()
  await expect(page).toHaveURL(new RegExp(`/observability/logs\\?projectId=${encodeURIComponent(projectId!)}&runId=run-studio-diagnostic&mode=history$`))
  expect((await streamRequest).url()).toContain('runId=run-studio-diagnostic')
  const historyUrl = new URL((await historyRequest).url())
  expect(historyUrl.pathname).toContain(projectServicePath(projectId!, 'rest', 'logs'))
  expect(historyUrl.searchParams.get('runId')).toBe('run-studio-diagnostic')
  expect(historyUrl.searchParams.get('from')).toBeNull()
  expect(historyUrl.searchParams.get('to')).toBeNull()
  await expect(page.getByText('Historical Logs', { exact: true })).toBeVisible()
  await expect(page.getByText('RUN_LOG_MARKER', { exact: true })).toBeVisible()
  expect(previousProjectLogRequests).toBe(0)

  await page.getByRole('button', { name: 'AI Summarize', exact: true }).click()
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
  const extensionEntry = join(
    process.env.KB_HOME ?? join(process.env.HOME ?? '', '.kb'),
    'store', 'entries', `@kb-labs+commit@${commitVersion!}`,
    'node_modules', '@kb-labs', 'commit', 'dist', 'index.js',
  )
  expect(commitPin?.resolvedPath).toBe(`store:${encodeURIComponent('@kb-labs/commit')}@${encodeURIComponent(commitVersion!)}`)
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
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered project').toBeTruthy()
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), projectId!)

  const base = `${GATEWAY}${projectServicePath(projectId!, 'rest')}`
  const seedResponse = await page.request.get(`${base}/analytics/events?type=llm.completion.completed&limit=10`)
  expect(seedResponse.ok()).toBe(true)
  const seed = await seedResponse.json() as {
    events?: Array<{
      type: string
      ts: string
      source: { product: string; version: string }
      actor?: { name?: string; type: string }
      payload?: Record<string, unknown>
    }>
  }
  const completion = seed.events?.find(event => event.type === 'llm.completion.completed')
  expect(completion, 'deterministic Commit generation should record a real completion event').toBeTruthy()
  const source = completion!.source.product

  await page.goto(`${GATEWAY}/analytics/events`)
  await expect(page.getByRole('heading', { name: 'Event Log', exact: true })).toBeVisible()
  const typeFilter = page.getByRole('combobox').nth(0)
  await typeFilter.click()
  await page.getByText('llm.completion.completed', { exact: true }).last().click()
  const sourceFilter = page.getByRole('combobox').nth(1)
  await sourceFilter.click()
  await page.getByText(source, { exact: true }).last().click()
  const filteredEventsRequest = page.waitForResponse(response => response.url().includes('/analytics/events?')
    && response.url().includes('type=llm.completion.completed') && response.url().includes(`source=${encodeURIComponent(source)}`))
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  const filteredResponse = await filteredEventsRequest
  expect(filteredResponse.ok()).toBe(true)
  await expect(page.getByText('llm.completion.completed', { exact: true }).first()).toBeVisible()
  await expect(page.getByText(source, { exact: true }).last()).toBeVisible()
  const filteredRows = await page.locator('tbody tr').allTextContents()
  expect(filteredRows.length).toBeGreaterThan(0)
  for (const row of filteredRows) {
    expect(row).toContain('llm.completion.completed')
    expect(row).toContain(source)
  }

  await page.getByText('llm.completion.completed', { exact: true }).first().click()
  await expect(page.getByText('Payload', { exact: true })).toBeVisible()
  await expect(page.getByText(source, { exact: true }).last()).toBeVisible()
  await expect(page.getByText(`v${completion!.source.version}`, { exact: true })).toBeVisible()
  await expect(page.getByText(new Date(completion!.ts).toLocaleString(), { exact: true })).toBeVisible()
  if (completion!.actor?.name) await expect(page.getByText(completion!.actor.name, { exact: true })).toBeVisible()
  await expect(page.getByText('e2e-deterministic', { exact: false }).last()).toBeVisible()

  await page.goto(`${GATEWAY}/analytics/llm`)
  await expect(page.getByRole('heading', { name: 'LLM Usage Analytics', exact: true })).toBeVisible()
  const sevenDayRequest = page.waitForResponse(response => response.url().includes('/adapters/llm/usage?')
    && response.url().includes('from=') && response.url().includes('to='))
  await page.getByRole('combobox').first().click()
  await page.getByText('Last 7 days', { exact: true }).click()
  const sevenDayResponse = await sevenDayRequest
  expect(sevenDayResponse.ok()).toBe(true)
  const rangeUrl = new URL(sevenDayResponse.url())
  expect(Date.now() - Date.parse(rangeUrl.searchParams.get('from')!)).toBeLessThan(8 * 24 * 60 * 60 * 1000)

  const dailyRequest = page.waitForResponse(response => response.url().includes('/adapters/llm/daily-stats?')
    && response.url().includes('models=e2e-deterministic'))
  await page.getByRole('combobox').nth(1).click()
  await page.getByText(/e2e-deterministic \(/).click()
  const dailyResponse = await dailyRequest
  expect(dailyResponse.ok()).toBe(true)
  expect(new URL(dailyResponse.url()).searchParams.get('models')).toBe('e2e-deterministic')
  await expect(page.getByText('Usage by Model', { exact: true })).toBeVisible()
  await expect(page.getByText('Daily Usage Trend', { exact: true })).toBeVisible()
  const allModelsRequest = page.waitForResponse(response => response.url().includes('/adapters/llm/daily-stats?')
    && !new URL(response.url()).searchParams.has('models'))
  await page.locator('.ant-select-selection-item-remove').last().click()
  const allModelsResponse = await allModelsRequest
  expect(allModelsResponse.ok()).toBe(true)
})
