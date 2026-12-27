import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { buildStudioMutationHeaders } from '@kb-labs/e2e-shared/studio-guards.js'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' || process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1'
const accessMode = process.env.KB_ACCESS_MODE ?? 'local'
const configuredProjectId = process.env.KB_STUDIO_PROJECT_ID ?? ''

interface ProjectEntry {
  id: string
  name: string
  status?: string
}

interface Envelope<T> {
  ok?: boolean
  data?: T
  error?: { code?: string; message?: string }
}

interface StudioRegistryPlugin {
  pluginId: string
  remoteEntryUrl?: string
}

interface MarketplacePackageList {
  entries: Array<{ id?: string; name?: string; kind?: string }>
  total: number
}

interface ActivitySnapshotResponse {
  records: Array<{ id: string; recordType?: string }>
  cursor: string
  nextPageToken?: string
}

interface AgentSessionsResponse {
  sessions: Array<{ id: string; name?: string; agentId?: string }>
  total: number
}

async function signInIfSecured(page: Page): Promise<void> {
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

async function fetchRegisteredProjects(request: APIRequestContext): Promise<ProjectEntry[]> {
  const response = await request.get(`${GATEWAY}/api/v1/projects`)
  expect(response.status(), 'GET /api/v1/projects must respond 200 on the live host').toBe(200)
  const body = await response.json() as Envelope<ProjectEntry[]>
  expect(body.ok, 'GET /api/v1/projects must return ok: true').toBe(true)
  expect(Array.isArray(body.data), 'GET /api/v1/projects must return an array of projects').toBe(true)
  const projects = body.data ?? []
  expect(projects.length, 'Live Release 1 smoke requires at least one registered project').toBeGreaterThan(0)
  return projects
}

async function openProjectInStudio(page: Page): Promise<{ active: ProjectEntry; all: ProjectEntry[] }> {
  await signInIfSecured(page)
  const all = await fetchRegisteredProjects(page.request)
  const active = (configuredProjectId ? all.find(project => project.id === configuredProjectId) : undefined) ?? all[0]!
  await page.addInitScript((projectId: string) => {
    localStorage.setItem('kb-studio-active-project', projectId)
  }, active.id)
  return { active, all }
}

test('live project registry and active project switching @S-336.9', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host')
  test.setTimeout(60_000)

  const { active, all } = await openProjectInStudio(page)

  await page.goto(`${GATEWAY}/`)
  await expect(
    page.getByRole('heading', { name: 'Set up your first project', exact: true }),
    'Registered host must enter the main Studio shell instead of empty-state onboarding',
  ).toHaveCount(0)

  const selector = page.getByRole('button', { name: `Active project: ${active.name}` })
  await expect(selector, 'Active project selector must reflect the real registered project').toBeVisible()

  if (all.length > 1) {
    const secondary = all.find(project => project.id !== active.id)!
    await selector.click()
    await page.getByRole('menuitem', { name: secondary.name, exact: true }).click()
    await expect(page.getByRole('button', { name: `Active project: ${secondary.name}` })).toBeVisible()
    const storedAfterSwitch = await page.evaluate(() => localStorage.getItem('kb-studio-active-project'))
    expect(storedAfterSwitch, 'Switching project must persist the secondary project id').toBe(secondary.id)

    await page.getByRole('button', { name: `Active project: ${secondary.name}` }).click()
    await page.getByRole('menuitem', { name: active.name, exact: true }).click()
    await expect(page.getByRole('button', { name: `Active project: ${active.name}` })).toBeVisible()
  }

  await page.goto(`${GATEWAY}/projects`)
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible()
  await expect(page.getByText(active.name, { exact: true }).first()).toBeVisible()
})

test('live marketplace catalog and installed plugins view @S-342.1 @S-342.5', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host')
  test.setTimeout(60_000)

  const { active } = await openProjectInStudio(page)

  const installedPluginsResponse = await page.request.get(
    `${GATEWAY}/api/v1/plugins?projectId=${encodeURIComponent(active.id)}`,
  )
  expect(
    installedPluginsResponse.status(),
    'GET /api/v1/plugins?projectId=... must respond 200 on the live host',
  ).toBe(200)
  const installedPlugins = await installedPluginsResponse.json() as Envelope<unknown[]>
  expect(installedPlugins.ok, 'GET /api/v1/plugins must return ok: true').toBe(true)
  expect(Array.isArray(installedPlugins.data), 'GET /api/v1/plugins must return an array').toBe(true)

  const adaptersResponse = await page.request.get(
    `${GATEWAY}/api/v1/marketplace/packages?scope=platform&kind=adapter`,
  )
  expect(
    adaptersResponse.status(),
    'GET /api/v1/marketplace/packages?scope=platform&kind=adapter must respond 200',
  ).toBe(200)
  const adapters = await adaptersResponse.json() as MarketplacePackageList
  expect(Array.isArray(adapters.entries), 'Marketplace packages response must contain entries array').toBe(true)
  expect(typeof adapters.total, 'Marketplace packages response must contain numeric total').toBe('number')

  const catalogStatusResponse = await page.request.get(
    `${GATEWAY}/api/v1/marketplace/registry/catalog/status`,
  )
  expect(
    catalogStatusResponse.status(),
    'GET /api/v1/marketplace/registry/catalog/status must respond 200',
  ).toBe(200)
  const catalogStatus = await catalogStatusResponse.json() as { trustedInstallAvailable?: boolean }
  expect(typeof catalogStatus.trustedInstallAvailable, 'Registry catalog status must report boolean availability').toBe('boolean')

  const liveMarketplaceRequest = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname
    return pathname === '/api/v1/marketplace/packages' || pathname === '/api/v1/plugins'
  })
  await page.goto(`${GATEWAY}/marketplace`)
  const observed = await liveMarketplaceRequest
  expect(observed.status(), `Live Marketplace request ${observed.url()} must succeed`).toBe(200)

  const marketplaceNav = page.getByRole('navigation', { name: 'Marketplace navigation' })
  await expect(marketplaceNav).toBeVisible()
  await expect(marketplaceNav.getByRole('link', { name: 'Discover', exact: true })).toBeVisible()

  await page.goto(`${GATEWAY}/marketplace?tab=discover`)
  await expect(page.getByPlaceholder('Search packages')).toBeVisible()
})

test('live activity inbox, views, and record detail @S-354.1 @S-358.1', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host')
  test.setTimeout(60_000)

  const { active } = await openProjectInStudio(page)
  const mutationHeaders = await buildStudioMutationHeaders(page, GATEWAY)
  const snapshotUrl = `${GATEWAY}${projectServicePath(active.id, 'rest', 'activity/activity.snapshot')}`

  for (const view of ['inbox', 'live', 'history'] as const) {
    const response = await page.request.post(snapshotUrl, { headers: mutationHeaders, data: { view } })
    expect(response.status(), `POST activity.snapshot (${view}) must respond 200`).toBe(200)
    const body = await response.json() as Envelope<ActivitySnapshotResponse>
    expect(body.ok, `activity.snapshot (${view}) must return ok: true`).toBe(true)
    expect(Array.isArray(body.data?.records), `activity.snapshot (${view}) must return records array`).toBe(true)
    expect(typeof body.data?.cursor, `activity.snapshot (${view}) must return a cursor`).toBe('string')
  }

  const historyResponse = await page.request.post(snapshotUrl, { headers: mutationHeaders, data: { view: 'history' } })
  const historyBody = await historyResponse.json() as Envelope<ActivitySnapshotResponse>
  const firstRecord = historyBody.data?.records?.[0]

  const liveSnapshotPromise = page.waitForResponse((response) =>
    response.request().method() === 'POST'
    && new URL(response.url()).pathname.endsWith('/activity/activity.snapshot'),
  )
  await page.goto(`${GATEWAY}/p/activity`)
  const observedSnapshot = await liveSnapshotPromise
  expect(observedSnapshot.status(), 'Live Activity UI snapshot request must return 200').toBe(200)

  await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible({ timeout: 20_000 })
  for (const tabName of ['For you', 'Live', 'History']) {
    const tab = page.getByRole('tab', { name: tabName })
    await expect(tab).toBeVisible()
    await tab.click()
  }

  if (firstRecord) {
    const readResponse = await page.request.post(
      `${GATEWAY}${projectServicePath(active.id, 'rest', 'activity/activity.read')}`,
      { headers: mutationHeaders, data: { id: firstRecord.id } },
    )
    expect(readResponse.status(), `POST activity.read for ${firstRecord.id} must respond 200`).toBe(200)
    const readBody = await readResponse.json() as Envelope<{ record?: { id?: string } }>
    expect(readBody.ok, 'activity.read must return ok: true').toBe(true)
    expect(readBody.data?.record?.id, 'activity.read must return the requested record').toBe(firstRecord.id)

    await page.goto(`${GATEWAY}/p/activity?record=${encodeURIComponent(firstRecord.id)}`)
    await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible({ timeout: 20_000 })
  }
})

test('live agents page mount and chat list @S-364.1', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host')
  test.setTimeout(60_000)

  const { active } = await openProjectInStudio(page)

  const registryResponse = await page.request.get(
    `${GATEWAY}${projectServicePath(active.id, 'rest', 'studio/registry')}`,
  )
  expect(registryResponse.status(), 'Project studio/registry must respond 200').toBe(200)
  const registryBody = await registryResponse.json() as Envelope<{ plugins?: StudioRegistryPlugin[] }>
  expect(registryBody.ok, 'Project studio/registry must return ok: true').toBe(true)
  const plugins = registryBody.data?.plugins ?? []
  const agentsInstalled = plugins.some(
    plugin => plugin.pluginId === '@kb-labs/agents' || plugin.pluginId === 'agents',
  )
  expect(
    agentsInstalled,
    'Release 1 requires @kb-labs/agents to be installed in the active project Studio registry (live smoke must not skip)',
  ).toBe(true)

  const sessionsUrl = `${GATEWAY}${projectServicePath(active.id, 'rest', 'plugins/agents/sessions?limit=50')}`
  const sessionsResponse = await page.request.get(sessionsUrl)
  expect(
    sessionsResponse.status(),
    'GET /api/v1/projects/:id/rest/plugins/agents/sessions must respond 200',
  ).toBe(200)
  const sessionsBody = await sessionsResponse.json() as AgentSessionsResponse
  expect(Array.isArray(sessionsBody.sessions), 'Agents sessions response must contain sessions array').toBe(true)
  expect(typeof sessionsBody.total, 'Agents sessions response must contain numeric total').toBe('number')

  const commandsResponse = await page.request.get(
    `${GATEWAY}${projectServicePath(active.id, 'rest', 'plugins/agents/commands')}`,
  )
  expect(
    commandsResponse.status(),
    'GET /api/v1/projects/:id/rest/plugins/agents/commands must respond 200',
  ).toBe(200)

  const liveSessionsPromise = page.waitForResponse((response) =>
    response.request().method() === 'GET'
    && new URL(response.url()).pathname.endsWith('/plugins/agents/sessions'),
  )
  await page.goto(`${GATEWAY}/p/agent`)
  const observedSessions = await liveSessionsPromise
  expect(observedSessions.status(), 'Live Agents UI sessions fetch must return 200').toBe(200)

  await expect(page.getByRole('navigation', { name: 'Agent chats' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'New chat', exact: true })).toBeVisible()
  await expect(page.getByPlaceholder('Search chats')).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Retry chats', exact: true }),
    'Live Agents chat list must load without falling back to error retry state',
  ).toHaveCount(0)
})
