import { test, expect } from '@playwright/test'
import { buildStudioMutationHeaders } from '@kb-labs/e2e-shared/studio-guards.js'
import { access, mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const STUDIO = (process.env.STUDIO_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
const enabled = process.env.KB_DEV_STAND_E2E === '1'
const deepUrl = `${STUDIO}/p/workflows/definitions?tab=recent#run-42`
const aliasHelp = 'Alias: start with a letter or number; use only letters, numbers, dots, underscores, or hyphens (up to 64 characters).'
const aliasError = 'Project name must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens (up to 64 characters).'
const pickerUnavailable = 'Folder picker unavailable on this Host. Enter an absolute path visible to Host.'

type PickerReply = {
  status: number
  payload: Record<string, unknown>
}

async function expectOnboarding(page: import('@playwright/test').Page) {
  await expect(page.getByTestId('project-onboarding')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Set up your first project', exact: true })).toBeVisible()
  await expect(page.getByText('Create new', { exact: true })).toBeVisible()
  await expect(page.getByText('Connect existing', { exact: true })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Create new', exact: true })).toBeChecked()
  await expect(page.getByRole('menuitem')).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Active project' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toHaveCount(0)
}

async function mockPicker(page: import('@playwright/test').Page, replies: PickerReply[]) {
  const calls: Array<{ method: string; body: string | null; status: number }> = []
  await page.route('**/api/v1/projects/pick-folder', async (route) => {
    const request = route.request()
    const reply = replies[calls.length]
    expect(reply, 'Studio should call only the expected mocked Host picker actions').toBeTruthy()
    expect(request.method()).toBe('POST')
    expect(request.postData()).toBeNull()
    calls.push({ method: request.method(), body: request.postData(), status: reply!.status })
    await route.fulfill({
      status: reply!.status,
      contentType: 'application/json',
      body: JSON.stringify(reply!.payload),
    })
  })
  return calls
}

async function cleanupProjects(page: import('@playwright/test').Page, root: string) {
  const response = await page.request.get(`${GATEWAY}/api/v1/projects`).catch(() => undefined)
  if (response?.ok()) {
    const payload = await response.json() as { data?: Array<{ id: string; path: string }> }
    const ownedIds = (payload.data ?? []).filter((project) => {
      const rel = relative(root, project.path)
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep))
    }).map((project) => project.id)
    const headers = await buildStudioMutationHeaders(page, GATEWAY, { json: false })
    await Promise.all(ownedIds.map((id) => page.request.delete(`${GATEWAY}/api/v1/projects/${encodeURIComponent(id)}`, { headers }).catch(() => undefined)))
  }
}

test('local empty registry gates the app through create, last-project removal, and connect @S-336.1 @S-336.2 @S-336.3 @S-336.4 @S-336.5 @S-336.6 @S-336.7 @S-336.8 @S-336.10 @S-336.11 @S-120.10', async ({ page }) => {
  test.skip(!enabled, 'Runs against the isolated workspace dev stand when KB_DEV_STAND_E2E=1')
  test.setTimeout(90_000)

  const initialProjects = await page.request.get(`${GATEWAY}/api/v1/projects`)
  expect(initialProjects.status()).toBe(200)
  expect(await initialProjects.json()).toMatchObject({ ok: true, data: [] })

  const root = await realpath(await mkdtemp(join(tmpdir(), 'kb-studio-onboarding-local-')))
  const selectedParentPath = join(root, 'parent with spaces ü')
  const occupiedPath = join(selectedParentPath, 'existing project ü')
  const markerPath = join(occupiedPath, 'keep.txt')
  const markerContent = 'existing project data stays untouched\n'
  const createdFolderName = 'новый проект'
  const createdPath = join(selectedParentPath, createdFolderName)
  const invalidPath = join(selectedParentPath, 'invalid-alias')
  const replyPath = (path: string | null): PickerReply => ({ status: 200, payload: { ok: true, data: { path } } })
  let loginRequestCount = 0

  await mkdir(selectedParentPath)
  await mkdir(occupiedPath)
  await writeFile(markerPath, markerContent)
  const pickerCalls = await mockPicker(page, [
    replyPath(selectedParentPath),
    replyPath(null),
    {
      status: 503,
      payload: {
        ok: false,
        error: { code: 'KB_HOST_FOLDER_PICKER_UNAVAILABLE', message: pickerUnavailable },
      },
    },
    replyPath(occupiedPath),
  ])

  try {
    await page.addInitScript(() => localStorage.setItem('kb-studio-active-project', 'stale-project-id'))
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (request.method() === 'POST' && url.pathname === '/api/auth/login') loginRequestCount += 1
    })
    const localProfile = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/me')
    await page.goto(deepUrl)
    expect((await localProfile).status()).toBe(200)
    expect(page.url()).toBe(deepUrl)
    await expectOnboarding(page)
    expect(loginRequestCount).toBe(0)

    await page.getByRole('button', { name: 'Choose parent folder', exact: true }).click()
    await expect(page.getByLabel('Parent folder')).toHaveValue(selectedParentPath)
    await page.getByRole('button', { name: 'Choose parent folder', exact: true }).click()
    await expect(page.getByLabel('Parent folder')).toHaveValue(selectedParentPath)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await page.getByRole('button', { name: 'Choose parent folder', exact: true }).click()
    await expect(page.getByRole('alert')).toHaveText(pickerUnavailable)
    await expect(page.getByLabel('Parent folder')).toHaveValue(selectedParentPath)
    await expect(page.getByLabel('Parent folder')).toBeEditable()
    expect(pickerCalls.slice(0, 3)).toEqual([
      { method: 'POST', body: null, status: 200 },
      { method: 'POST', body: null, status: 200 },
      { method: 'POST', body: null, status: 503 },
    ])

    await page.getByLabel('Project name').fill('not a valid alias')
    await page.getByLabel('Parent folder').fill(selectedParentPath)
    await page.getByLabel('New folder name').fill('invalid-alias')
    await page.getByRole('button', { name: 'Create project', exact: true }).last().click()
    await expect(page.getByText(aliasError, { exact: true })).toBeVisible()
    await expect(access(invalidPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await (await page.request.get(`${GATEWAY}/api/v1/projects`)).json()).toMatchObject({ ok: true, data: [] })
    await expectOnboarding(page)

    await page.getByLabel('Project name').fill('rejected-duplicate-target')
    await page.getByLabel('New folder name').fill('existing project ü')
    const duplicateResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.request().method() === 'POST' && url.pathname === '/api/v1/projects/create'
    })
    await page.getByRole('button', { name: 'Create project', exact: true }).last().click()
    const duplicateResponse = await duplicateResponsePromise
    expect(duplicateResponse.status()).toBe(400)
    expect(await duplicateResponse.json()).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } })
    await expect(page.getByRole('alert').filter({ hasText: /already exists/i })).toBeVisible()
    await expectOnboarding(page)
    expect(await readdir(occupiedPath)).toEqual(['keep.txt'])
    expect(await readFile(markerPath, 'utf8')).toBe(markerContent)
    expect(await (await page.request.get(`${GATEWAY}/api/v1/projects`)).json()).toMatchObject({ ok: true, data: [] })

    await page.getByLabel('Project name').fill('studio-created-project')
    await page.getByLabel('New folder name').fill(createdFolderName)
    const createResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.request().method() === 'POST' && url.pathname === '/api/v1/projects/create'
    })
    await page.getByRole('button', { name: 'Create project', exact: true }).last().click()
    const createResponse = await createResponsePromise
    expect(createResponse.status()).toBe(201)
    expect(createResponse.request().postDataJSON()).toEqual({
      parentPath: selectedParentPath,
      folderName: createdFolderName,
      name: 'studio-created-project',
    })
    const created = await createResponse.json() as { data?: { id: string; path: string; name: string } }
    expect(created.data).toMatchObject({ path: createdPath, name: 'studio-created-project' })
    expect(await readdir(createdPath)).toEqual([])
    await expect(page).toHaveURL(deepUrl)
    await expect(page.getByRole('heading', { name: 'Workflow Definitions', exact: true })).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'Active project' })).toBeVisible()
    await expect(page.locator('.ant-select-selection-item').filter({ hasText: 'studio-created-project' })).toBeVisible()
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)

    await page.reload()
    await expect(page).toHaveURL(deepUrl)
    await expect(page.getByRole('heading', { name: 'Workflow Definitions', exact: true })).toBeVisible()
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)

    await page.goto(`${STUDIO}/projects`)
    const createdRow = page.getByRole('row').filter({ hasText: 'studio-created-project' })
    await createdRow.getByRole('button', { name: /Actions/ }).click()
    await page.getByRole('menuitem', { name: 'Remove', exact: true }).click()
    await page.getByRole('button', { name: 'Unregister', exact: true }).click()
    await expectOnboarding(page)
    expect(await readdir(createdPath)).toEqual([])

    await page.goto(deepUrl)
    await expectOnboarding(page)
    await page.getByText('Connect existing', { exact: true }).click()
    await expect(page.getByRole('radio', { name: 'Connect existing', exact: true })).toBeChecked()
    await page.getByLabel('Project name').fill('connected-existing-project')
    await page.getByRole('button', { name: 'Choose project folder', exact: true }).click()
    await expect(page.getByLabel('Project folder')).toHaveValue(occupiedPath)
    const connectResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.request().method() === 'POST' && url.pathname === '/api/v1/projects'
    })
    await page.getByRole('button', { name: 'Connect project', exact: true }).click()
    const connectResponse = await connectResponsePromise
    expect(connectResponse.status()).toBe(201)
    expect(connectResponse.request().postDataJSON()).toEqual({ path: occupiedPath, name: 'connected-existing-project' })
    await expect(page).toHaveURL(deepUrl)
    await expect(page.getByRole('heading', { name: 'Workflow Definitions', exact: true })).toBeVisible()
    await expect(page.locator('.ant-select-selection-item').filter({ hasText: 'connected-existing-project' })).toBeVisible()
    expect(await readdir(occupiedPath)).toEqual(['keep.txt'])
    expect(await readFile(markerPath, 'utf8')).toBe(markerContent)
    expect(pickerCalls).toHaveLength(4)
  } finally {
    await cleanupProjects(page, root)
    await rm(root, { recursive: true, force: true })
  }
})

test('registry loading and errors never open the main Studio shell @S-336.2 @S-120.10', async ({ page }) => {
  test.skip(!enabled, 'Runs against the isolated workspace dev stand when KB_DEV_STAND_E2E=1')
  test.setTimeout(60_000)

  const initialProjects = await page.request.get(`${GATEWAY}/api/v1/projects`)
  expect(initialProjects.status()).toBe(200)
  expect(await initialProjects.json()).toMatchObject({ ok: true, data: [] })

  let releaseFirstRequest!: () => void
  let signalFirstRequest!: () => void
  const firstRequestReached = new Promise<void>((resolve) => { signalFirstRequest = resolve })
  const firstRequestGate = new Promise<void>((resolve) => { releaseFirstRequest = resolve })
  let requests = 0
  let recovered = false
  await page.route('**/api/v1/projects', async (route) => {
    requests += 1
    if (recovered) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: [] }) })
      return
    }
    if (requests === 1) {
      signalFirstRequest()
      await firstRequestGate
    }
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'KB_RUNTIME_UNEXPECTED', message: 'Temporary project registry failure.' } }),
    })
  })

  await page.addInitScript(() => localStorage.setItem('kb-studio-active-project', 'stale-project-id'))
  try {
    const navigation = page.goto(`${STUDIO}/p/workflows/definitions?tab=recent#run-42`)
    await firstRequestReached
    await expect(page.getByTestId('project-registry-loading')).toBeVisible()
    await expect(page.getByRole('menuitem')).toHaveCount(0)
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)
    releaseFirstRequest()
    await navigation

    await expect(page.getByRole('heading', { name: 'Projects unavailable', exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText('Studio could not load registered projects. Retry to try again.', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem')).toHaveCount(0)
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)
    expect(await page.evaluate(() => localStorage.getItem('kb-studio-active-project'))).toBe('stale-project-id')

    recovered = true
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(page.getByTestId('project-onboarding')).toBeVisible()
    await expect(page).toHaveURL(`${STUDIO}/p/workflows/definitions?tab=recent#run-42`)
    expect(await page.evaluate(() => localStorage.getItem('kb-studio-active-project'))).not.toBe('stale-project-id')
  } finally {
    releaseFirstRequest()
  }
})

test('secured empty registry authenticates first, then connects and restores deep route @S-336.1 @S-336.7 @S-336.8 @S-336.9 @S-120.10', async ({ page }) => {
  test.skip(!enabled, 'Runs against the isolated workspace dev stand when KB_DEV_STAND_E2E=1')
  test.setTimeout(60_000)

  const initialProjects = await page.request.get(`${GATEWAY}/api/v1/projects`)
  expect(initialProjects.status()).toBe(200)
  expect(await initialProjects.json()).toMatchObject({ ok: true, data: [] })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kb-studio-onboarding-secured-')))
  const selectedPath = join(root, 'project folder ü')
  const user = { userId: 'onboarding-user', email: 'onboarding@example.test', tenantId: 'onboarding-tenant' }
  let authenticated = false
  let meRequestCount = 0
  const sessionCookieValue = 'onboarding-session'

  await mkdir(selectedPath)
  await page.route('**/api/auth/me', async (route) => {
    meRequestCount += 1
    const cookie = route.request().headers().cookie ?? ''
    await route.fulfill(authenticated && cookie.includes(`kb_access=${sessionCookieValue}`)
      ? { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: user }) }
      : { status: 401, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'KB_AUTH_REQUIRED', message: 'Authentication is required.' } }) })
  })
  await page.route('**/api/auth/refresh', route => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } }) }))
  await page.route('**/api/auth/providers', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, data: { providers: [{ id: 'email-password', kind: 'password' }] } }),
  }))
  await page.route('**/api/auth/permissions', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, data: { permissions: [] } }),
  }))
  await page.route('**/api/auth/login', async (route) => {
    const body = route.request().postDataJSON() as { email?: string; password?: string }
    if (body.password !== 'correct-password') {
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'invalid_credentials' }) })
      return
    }
    authenticated = true
    await route.fulfill({
      status: 200,
      headers: { 'set-cookie': `kb_access=${sessionCookieValue}; Path=/; HttpOnly; SameSite=Lax` },
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: user }),
    })
  })
  const pickerCalls = await mockPicker(page, [{ status: 200, payload: { ok: true, data: { path: selectedPath } } }])

  try {
    await page.goto(deepUrl)
    await expect(page).toHaveURL(/\/login$/)
    await expect(page.getByLabel('Email')).toBeVisible()
    await expect(page.getByLabel('Password')).toBeVisible()
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)
    await page.getByLabel('Email').fill(user.email)
    await page.getByLabel('Password').fill('wrong-password')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page.getByRole('alert')).toHaveText('Invalid credentials')
    await expect(page).toHaveURL(/\/login$/)
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)

    await page.getByLabel('Password').fill('correct-password')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expectOnboarding(page)
    await expect(page).toHaveURL(deepUrl)
    await expect(page.getByText(user.email, { exact: true })).toHaveCount(0)
    expect(await page.context().cookies(STUDIO)).toContainEqual(expect.objectContaining({ name: 'kb_access', value: sessionCookieValue }))

    await page.getByText('Connect existing', { exact: true }).click()
    await expect(page.getByRole('radio', { name: 'Connect existing', exact: true })).toBeChecked()
    await page.getByLabel('Project name').fill('connected-secured-project')
    await page.getByRole('button', { name: 'Choose project folder', exact: true }).click()
    await expect(page.getByLabel('Project folder')).toHaveValue(selectedPath)
    const connectResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.request().method() === 'POST' && url.pathname === '/api/v1/projects'
    })
    await page.getByRole('button', { name: 'Connect project', exact: true }).click()
    const connectResponse = await connectResponsePromise
    expect(connectResponse.status()).toBe(201)
    await expect(page).toHaveURL(deepUrl)
    await expect(page.getByRole('heading', { name: 'Workflow Definitions', exact: true })).toBeVisible()
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)

    const requestsBeforeReload = meRequestCount
    await page.reload()
    await expect(page).toHaveURL(deepUrl)
    await expect(page.getByRole('heading', { name: 'Workflow Definitions', exact: true })).toBeVisible()
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)
    expect(meRequestCount).toBeGreaterThan(requestsBeforeReload)
    expect(authenticated).toBe(true)
    expect(pickerCalls).toHaveLength(1)
  } finally {
    await cleanupProjects(page, root)
    await rm(root, { recursive: true, force: true })
  }
})
