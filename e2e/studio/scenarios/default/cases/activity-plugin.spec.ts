import { test, expect } from '@playwright/test'
import { runProcessSync } from '../../../kb-command'
import { join } from 'node:path'

const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' &&
  process.env.KB_STUDIO_EMPTY_PROJECT_PHASE !== '1' && (process.env.KB_ACCESS_MODE ?? 'local') === 'local'
const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')

type Fixture = { directory: string; marker: string; id: string; nameA: string }

function fixture(command: string, ...args: string[]): unknown {
  const workspace = process.env.KB_JOURNEY_WORKSPACE_ROOT
  const script = process.env.KB_JOURNEY_RESOURCE_LAYOUT === 'runner-image'
    ? '/opt/kb-journey/e2e/studio/helpers/activity_plugin_fixture.py'
    : workspace ? join(workspace, 'e2e/studio/helpers/activity_plugin_fixture.py') : undefined
  if (!script) throw new Error('The Activity plugin fixture path is unavailable')
  const output = runProcessSync('python3', [script, command, ...args], {
    encoding: 'utf8', env: { ...process.env, KB_JOURNEY_CLI_PATH: process.env.KB_STUDIO_KB_BIN },
    timeout: 180_000,
  })
  return JSON.parse(output)
}

test('Studio shows work published by the installed SDK plugin @S-359.2', async ({ page }) => {
  test.skip(!enabled, 'Requires the isolated local Studio journey')
  test.setTimeout(240_000)
  const setup = fixture('setup') as Fixture
  try {
    // Select by registered ID using the real project list, whose response is supplied by the Host.
    const projects = await page.request.get(gateway + '/api/v1/projects')
    const body = await projects.json() as { data: { id: string; name: string }[] }
    const project = body.data.find(item => item.name === setup.nameA)
    expect(project).toBeTruthy()
    await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), project!.id)
    await page.goto(gateway + '/p/activity')
    await page.getByRole('tab', { name: 'Live' }).click()
    await expect(page.getByRole('button', { name: new RegExp('^' + setup.marker) })).toBeVisible()
    const result = fixture('finish', setup.directory, setup.marker, setup.id, setup.nameA) as {
      root: { id: string }; child: { id: string }
    }
    expect(result.root.id).toBe(setup.id)
    await page.reload()
    await page.getByRole('tab', { name: 'History' }).click()
    const root = page.getByRole('button', { name: new RegExp('^' + setup.marker + '(?! child)') })
    await expect(root).toHaveCount(1)
    await page.getByRole('button', { name: 'Expand ' + setup.marker }).click()
    await expect(page.getByRole('button', { name: new RegExp('^' + setup.marker + ' child') })).toHaveCount(1)
    await root.click()
    await expect(page.getByText('Root finished', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: new RegExp('^' + setup.marker + ' child') }).click()
    await expect(page.getByText('Child finished', { exact: true })).toBeVisible()
  } finally {
    fixture('cleanup', setup.directory)
  }
})
