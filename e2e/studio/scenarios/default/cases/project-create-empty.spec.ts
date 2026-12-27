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
const secured = process.env.KB_ACCESS_MODE === 'secured'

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

test('native Host folder selection and cancellation preserve the chosen parent @S-336.3 @S-336.4', async ({ page }) => {
  const parent = process.env.KB_STUDIO_PICKER_PARENT
  test.skip(!enabled || secured || !parent, 'Requires a desktop Host selecting KB_STUDIO_PICKER_PARENT then cancelling the second dialog')
  test.setTimeout(260_000)
  await page.goto(deepUrl)
  await expectOnboarding(page)
  const choose = page.getByRole('button', { name: 'Choose parent folder' })
  for (const expected of [parent, null]) {
    const picked = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/projects/pick-folder',
      { timeout: 125_000 })
    await choose.click()
    const response = await picked
    expect(response.request().method()).toBe('POST')
    expect(response.request().postData()).toBeNull()
    expect(response.status()).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, data: { path: expected } })
    await expect(page.getByLabel('Parent folder')).toHaveValue(parent!)
    await expect(page.getByRole('alert')).toHaveCount(0)
  }
  await expectOnboarding(page)
})

test('local empty registry gates the app through create, last-project removal, and connect @S-336.1 @S-336.2 @S-336.5 @S-336.6 @S-336.7 @S-336.8 @S-336.9 @S-336.10 @S-336.11 @S-120.10', async ({ page }) => {
  test.skip(!enabled || secured, 'Runs against the isolated workspace dev stand when KB_DEV_STAND_E2E=1')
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
  let loginRequestCount = 0

  await mkdir(selectedParentPath)
  await mkdir(occupiedPath)
  await writeFile(markerPath, markerContent)
  try {
    await page.addInitScript(() => localStorage.setItem('kb-studio-active-project', 'stale-project-id'))
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (request.method() === 'POST' && url.pathname === '/api/auth/login') loginRequestCount += 1
    })
    const registry = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/projects')
    const localProfile = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/me')
    await page.goto(deepUrl)
    expect((await localProfile).status()).toBe(200)
    expect(page.url()).toBe(deepUrl)
    await expectOnboarding(page)
    expect(loginRequestCount).toBe(0)
    expect((await registry).status()).toBe(200)
    await expect.poll(() => page.evaluate(() => localStorage.getItem('kb-studio-active-project'))).toBeNull()

    await page.getByLabel('Parent folder').fill(selectedParentPath)
    await page.context().setOffline(true)
    try {
      await page.getByRole('button', { name: 'Choose parent folder' }).click()
      await expect(page.getByRole('alert')).toHaveText('Folder picker unavailable on this Host. Enter an absolute path visible to Host.')
      await expect(page.getByLabel('Parent folder')).toHaveValue(selectedParentPath)
      await expect(page.getByLabel('Parent folder')).toBeEditable()
    } finally {
      await page.context().setOffline(false)
    }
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
    await expect(page.getByRole('button', { name: 'Active project: studio-created-project' })).toBeVisible()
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
    await page.getByLabel('Project folder').fill(occupiedPath)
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
  } finally {
    await cleanupProjects(page, root)
    await rm(root, { recursive: true, force: true })
  }
})

test('secured empty registry authenticates first, then connects and restores deep route @S-336.1 @S-336.8 @S-336.9 @S-120.10', async ({ page }) => {
  test.skip(!enabled || !secured, 'Requires an empty secured dev stand')
  test.setTimeout(60_000)
  const email = process.env.KB_STUDIO_ADMIN_EMAIL
  const password = process.env.KB_STUDIO_ADMIN_PASSWORD
  expect(email).toBeTruthy()
  expect(password).toBeTruthy()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kb-studio-onboarding-secured-')))
  const selectedPath = join(root, 'project folder ü')
  await mkdir(selectedPath)
  const isProfile = (response: import('@playwright/test').Response) =>
    new URL(response.url()).pathname === '/api/auth/me'
  try {
    await page.goto(deepUrl)
    await expect(page).toHaveURL(/\/login$/)
    await expect(page.getByLabel('Email')).toBeVisible()
    await expect(page.getByLabel('Password')).toBeVisible()
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)
    await page.getByLabel('Email').fill(email!)
    await page.getByLabel('Password').fill(crypto.randomUUID())
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page.getByRole('alert')).toHaveText('Invalid credentials')
    await expect(page).toHaveURL(/\/login$/)
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)

    await page.getByLabel('Password').fill(password!)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expectOnboarding(page)
    await expect(page).toHaveURL(deepUrl)
    await expect(page.getByText(email!, { exact: true })).toHaveCount(0)
    const initialProjects = await page.request.get(`${GATEWAY}/api/v1/projects`)
    expect(initialProjects.status()).toBe(200)
    expect(await initialProjects.json()).toMatchObject({ ok: true, data: [] })

    await page.getByText('Connect existing', { exact: true }).click()
    await expect(page.getByRole('radio', { name: 'Connect existing', exact: true })).toBeChecked()
    await page.getByLabel('Project name').fill('connected-secured-project')
    await page.getByLabel('Project folder').fill(selectedPath)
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

    const profile = page.waitForResponse(isProfile)
    await page.reload()
    await expect(page).toHaveURL(deepUrl)
    await expect(page.getByRole('heading', { name: 'Workflow Definitions', exact: true })).toBeVisible()
    await expect(page.getByTestId('project-onboarding')).toHaveCount(0)
    expect((await profile).status()).toBe(200)
  } finally {
    await cleanupProjects(page, root)
    await rm(root, { recursive: true, force: true })
  }
})
