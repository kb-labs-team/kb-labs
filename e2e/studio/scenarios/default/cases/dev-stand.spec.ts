import { test, expect } from '@playwright/test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { runProcessSync } from '../../../kb-command'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const STUDIO = (process.env.STUDIO_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
const enabled = process.env.KB_DEV_STAND_E2E === '1'
const ROOT = resolve(process.cwd(), '../..')
const OFFSET = process.env.KB_DEV_STAND_NET_OFFSET ?? '0'

test('workspace dev stand serves Studio, runs a project workflow, and preserves it over restart @S-345.2 @S-345.3 @S-345.4 @S-345.5 @S-345.6 @S-345.7', async ({ page }) => {
  test.skip(!enabled, 'Runs against the isolated workspace dev stand when KB_DEV_STAND_E2E=1')
  test.setTimeout(180_000)

  const readyResponse = await page.request.get(`${GATEWAY}/api/ready`)
  expect(readyResponse.status()).toBe(200)
  const healthResponse = await page.request.get(`${GATEWAY}/api/observability/health`)
  expect(healthResponse.status()).toBe(200)
  expect(await healthResponse.json()).toMatchObject({
    ok: true,
    data: { serviceId: 'gateway', status: 'healthy', checks: expect.any(Array) },
  })

  const initialProjectsResponse = await page.request.get(`${GATEWAY}/api/v1/projects`)
  expect(initialProjectsResponse.status()).toBe(200)
  expect(await initialProjectsResponse.json()).toMatchObject({ ok: true, data: [] })

  const fixturePath = await realpath(await mkdtemp(join(tmpdir(), 'kb-dev-stand-project-')))
  let projectId: string | undefined
  try {
    const workflowDir = join(fixturePath, '.kb', 'workflows')
    const workflowContent = [
      'name: journey-hello', 'version: 1.0.0', 'inputs:', '  message:',
      '    type: string', '    required: true', 'on:', '  manual: true', 'jobs:',
      '  smoke:', '    runsOn: local', '    steps:',
      '      - name: Echo supplied message', '        id: echo-message',
      '        uses: builtin:shell', '        with:',
      '          command: \'echo ${{ inputs.message }} && echo "::kb-output::{\\"commit\\":\\"studio-artifact-visible\\"}"\'',
      '        artifacts:', '          commit:', '            type: json',
      '            source: steps.echo-message.outputs.commit',
      '            label: Studio artifact commit', '',
    ].join('\n')
    await mkdir(workflowDir, { recursive: true })
    await writeFile(join(workflowDir, 'journey-hello.yml'), workflowContent)

    await page.goto(`${STUDIO}/`)
    await expect(page.getByTestId('project-onboarding')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Set up your first project', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem')).toHaveCount(0)
    await page.getByText('Connect existing', { exact: true }).click()
    await expect(page.getByRole('radio', { name: 'Connect existing', exact: true })).toBeChecked()
    // The stand E2E doesn't open a native OS dialog; register its known fixture path.
    await page.route('**/api/v1/projects/pick-folder', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: { path: fixturePath } }),
    }))
    await page.getByRole('button', { name: 'Choose project folder', exact: true }).click()
    await expect(page.getByLabel('Project folder')).toHaveValue(fixturePath)
    await page.getByRole('button', { name: 'Connect project', exact: true }).click()
    await expect(page.getByRole('button', { name: /Active project:/ })).toBeVisible()
    await page.goto(`${STUDIO}/projects`)
    await expect(page.getByRole('row').filter({ hasText: fixturePath })).toBeVisible()
    expect(await readFile(join(workflowDir, 'journey-hello.yml'), 'utf8')).toBe(workflowContent)

    const projectsResponse = await page.request.get(`${GATEWAY}/api/v1/projects`)
    expect(projectsResponse.status()).toBe(200)
    const projects = await projectsResponse.json() as { data?: Array<{ id: string; path: string }> }
    const registered = projects.data?.find(project => project.path === fixturePath)
    expect(registered, 'Studio should register the isolated fixture project').toBeTruthy()
    projectId = registered!.id

    const workspaceKb = join(ROOT, 'kb')
    const kbHelp = runProcessSync(workspaceKb, ['--help'], { cwd: ROOT })
    expect(kbHelp).toMatch(/KB Labs|Usage|Commands/i)
    const projectList = JSON.parse(runProcessSync(workspaceKb, ['project', 'list', '--json'], { cwd: ROOT })) as {
      data?: { projects?: Array<{ id: string; path: string }> }
    }
    expect(projectList.data?.projects).toContainEqual(expect.objectContaining({ id: registered!.id, path: fixturePath }))

    const projectShow = JSON.parse(runProcessSync(workspaceKb, ['project', 'show', '.', '--json'], { cwd: fixturePath })) as {
      data?: { project?: { id: string; path: string } }
    }
    expect(projectShow.data?.project).toMatchObject({ id: registered!.id, path: fixturePath })

    await page.goto(`${STUDIO}/`)
    const selector = page.getByRole('button', { name: /Active project:/ })
    await selector.click()
    await page.getByRole('menuitem', { name: fixturePath.split('/').at(-1)!, exact: true }).click()
    await expect(page.getByRole('button', { name: `Active project: ${fixturePath.split('/').at(-1)!}` })).toBeVisible()

    await page.evaluate((id) => localStorage.setItem('kb-studio-active-project', id), registered!.id)
    await page.goto(`${STUDIO}/p/workflows/definitions`)
    await expect(page.getByRole('heading', { name: 'Workflow Definitions', exact: true })).toBeVisible()
    await expect(page.getByText('journey-hello', { exact: true }).first()).toBeVisible()
    const workflowRow = page.getByRole('row').filter({ hasText: 'journey-hello' })
    await workflowRow.getByRole('button', { name: /Run$/ }).click()
    await expect(page.getByText('Run Workflow: journey-hello', { exact: true })).toBeVisible()
    await page.getByLabel('message').fill('hello from dev stand')
    const runStartResponse = page.waitForResponse(response => {
      const url = new URL(response.url())
      return response.request().method() === 'POST'
        && url.pathname === projectServicePath(registered!.id, 'workflow', 'workflows/journey-hello/runs')
    })
    await page.getByRole('button', { name: /Run$/ }).last().click()
    const startResponse = await runStartResponse
    const requestBody = startResponse.request().postDataJSON() as { inputs?: Record<string, unknown> }
    console.info('[dev-stand E2E] workflow POST', JSON.stringify({
      method: startResponse.request().method(),
      path: new URL(startResponse.url()).pathname,
      status: startResponse.status(),
      inputs: requestBody.inputs,
    }))
    expect(requestBody.inputs).toEqual({ message: 'hello from dev stand' })
    expect(startResponse.ok(), `workflow start returned HTTP ${startResponse.status()}: ${await startResponse.text()}`).toBe(true)
    await expect(page).toHaveURL(/\/p\/workflows\/runs\//, { timeout: 30_000 })
    await expect(page.getByRole('heading', { name: 'journey-hello', exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('SUCCESS', { exact: true })).toBeVisible({ timeout: 30_000 })
    const runId = new URL(page.url()).pathname.split('/').at(-1)!

    // Playwright may be launched by pnpm with a PATH that puts a system Node
    // ahead of the Node binary that is running this test. Keep kb-dev's
    // resolved runtime aligned with the supported Node used by the E2E.
    const standEnv = {
      ...process.env,
      NVM_DIR: '',
      PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
    }
    runProcessSync('./scripts/dev-stand.sh', ['stop', '--net-offset', OFFSET], { cwd: ROOT, env: standEnv })
    runProcessSync('./scripts/dev-stand.sh', ['start', '--net-offset', OFFSET], { cwd: ROOT, env: standEnv })
    await expect.poll(async () => (await page.request.get(`${GATEWAY}/api/ready`)).status(), {
      timeout: 60_000,
      message: 'Gateway should be ready after restarting the workspace dev stand',
    }).toBe(200)
    const persistedProjectsResponse = await page.request.get(`${GATEWAY}/api/v1/projects`)
    expect(persistedProjectsResponse.status()).toBe(200)
    const persistedProjects = await persistedProjectsResponse.json() as { data?: Array<{ id: string; path: string }> }
    expect(persistedProjects.data).toContainEqual(expect.objectContaining({ id: registered!.id, path: fixturePath }))

    const runsResponse = await page.request.get(`${GATEWAY}${projectServicePath(registered!.id, 'workflow', 'runs')}`)
    expect(runsResponse.status()).toBe(200)
    const runPayload = await runsResponse.json() as { data?: { runs?: Array<{ id: string; status: string }> } }
    expect(runPayload.data?.runs).toContainEqual(expect.objectContaining({ id: runId, status: 'success' }))
    await page.goto(`${STUDIO}/p/workflows/runs/${encodeURIComponent(runId)}`)
    await expect(page.getByRole('heading', { name: 'journey-hello', exact: true })).toBeVisible()
    await expect(page.getByText('SUCCESS', { exact: true })).toBeVisible()
  } finally {
    try {
      if (projectId) {
        const unregisterResponse = await page.request.delete(`${GATEWAY}/api/v1/projects/${encodeURIComponent(projectId)}`)
        expect(unregisterResponse.status()).toBe(200)
        const remainingResponse = await page.request.get(`${GATEWAY}/api/v1/projects`)
        expect(remainingResponse.status()).toBe(200)
        const remaining = await remainingResponse.json() as { data?: Array<{ id: string; path: string }> }
        expect(remaining.data?.some(project => project.id === projectId || project.path === fixturePath)).toBe(false)
      }
    } finally {
      await rm(fixturePath, { recursive: true, force: true })
    }
  }
})
