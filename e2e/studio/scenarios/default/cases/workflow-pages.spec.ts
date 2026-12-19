import { test, expect, type APIRequestContext } from '@playwright/test';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import { GATEWAY, WORKFLOW, WORKFLOW_API_PREFIX } from '@kb-labs/e2e-shared/urls.js';
import { connectToInstalledStudio, installedProjectServiceUrl, openInstalledStudio } from '../../installed-studio';

const journeyEnabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1';
const accessMode = process.env.KB_ACCESS_MODE ?? 'local';
const projectId = process.env.KB_STUDIO_PROJECT_ID;
const projectBId = process.env.KB_STUDIO_PROJECT_B_ID;
const projectAName = process.env.KB_STUDIO_PROJECT_A_NAME;
const projectBName = process.env.KB_STUDIO_PROJECT_B_NAME;
const healthyRunId = process.env.KB_STUDIO_PROJECT_A_HEALTHY_RUN_ID;
const failedRunId = process.env.KB_STUDIO_DIAGNOSTIC_RUN_ID;
const emptyProjectBPhase = process.env.KB_STUDIO_EMPTY_PROJECT_B_PHASE === '1';

async function openWorkflowRuns(page: import('@playwright/test').Page, selectedProjectId: string) {
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), selectedProjectId);
  await page.goto(`${GATEWAY}/`);
  if (accessMode === 'secured') {
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Email').fill(process.env.KB_STUDIO_ADMIN_EMAIL!);
    await page.getByLabel('Password').fill(process.env.KB_STUDIO_ADMIN_PASSWORD!);
    await page.getByRole('button', { name: /sign in|log in/i }).click();
    await expect(page).not.toHaveURL(/\/login$/);
  }
  await page.goto(`${GATEWAY}/p/workflows/runs`);
  await expect(page.getByRole('heading', { name: 'Workflow Runs', exact: true })).toBeVisible();
}

/**
 * Studio workflow pages smoke tests.
 *
 * Checks that the built-in Studio workflow route and daemon API are available.
 *
 * Missing Studio or workflow routes fail because both are required services.
 */

// ── helpers ──────────────────────────────────────────────────────────────────

async function studioIsUp(
  request: APIRequestContext,
): Promise<boolean> {
  try {
    const res = await request.get(`${GATEWAY}/`, { timeout: 3000 });
    return res.status() === 200;
  } catch {
    return false;
  }
}

// ── tests ─────────────────────────────────────────────────────────────────────

test('SW-01: built-in Studio serves the workflow runs page', async ({ page }) => {
  await openInstalledStudio(page, '/p/workflows/runs');
  await expect(page.getByRole('heading', { name: 'Workflow Runs', exact: true })).toBeVisible();
});

test('SW-02: Studio SPA shell responds for /workflows route', async ({ request }) => {
  const up = await studioIsUp(request);
  expect(!up, 'Studio not available — run kb-dev start').toBe(false);

  // In a SPA all routes serve the same index.html — 404 would mean the route
  // is not caught by the gateway proxy/static fallback.
  const res = await request.get(`${GATEWAY}/workflows`);
  expect([200, 301, 302]).toContain(res.status());
  if (res.status() === 200) {
    const text = await res.text();
    expect(text.toLowerCase()).toContain('<html');
  }
});

test('SW-03: Studio SPA shell responds for /workflows/runs route', async ({ request }) => {
  const up = await studioIsUp(request);
  expect(!up, 'Studio not available — run kb-dev start').toBe(false);

  const res = await request.get(`${GATEWAY}/workflows/runs`);
  expect([200, 301, 302]).toContain(res.status());
});

test('SW-04: Workflow daemon API — /api/v1/runs used by runs list page', async ({ request }) => {
  await connectToInstalledStudio(request);
  const res = await request.get(installedProjectServiceUrl('workflow', 'runs', `${WORKFLOW}${WORKFLOW_API_PREFIX}/runs`));
  expect(res.status()).toBe(200);
  const body = await res.json();
  const runs = body.data?.runs ?? body.data ?? body.runs;
  expect(Array.isArray(runs)).toBe(true);
});

test('SW-05: Workflow daemon API — /api/v1/workflows used by definitions page', async ({ request }) => {
  await connectToInstalledStudio(request);
  const res = await request.get(installedProjectServiceUrl('workflow', 'workflows', `${WORKFLOW}${WORKFLOW_API_PREFIX}/workflows`));
  expect(res.status()).toBe(200);
  const body = await res.json();
  const workflows = body.data?.workflows ?? body.data ?? body.workflows;
  expect(Array.isArray(workflows)).toBe(true);
});

test('SW-06: Workflow daemon API — /api/v1/cron used by cron jobs page', async ({ request }) => {
  await connectToInstalledStudio(request);
  const res = await request.get(installedProjectServiceUrl('workflow', 'crons', `${WORKFLOW}${WORKFLOW_API_PREFIX}/crons`));
  expect(res.status()).toBe(200);
  const body = await res.json();
  const crons = body.data?.crons ?? body.crons ?? body.data;
  expect(Array.isArray(crons)).toBe(true);
});

test('selected project workflow history shows its successful and failed runs @S-021.1', async ({ page }) => {
  test.skip(!journeyEnabled, 'Enabled by the installed Studio journey hook');
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered workflow project').toBeTruthy();
  expect(healthyRunId, 'workflow journey must provide a successful run ID').toBeTruthy();
  expect(failedRunId, 'workflow journey must provide a failed run ID').toBeTruthy();

  await openWorkflowRuns(page, projectId!);
  await page.getByText('Table', { exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Table', exact: true })).toBeChecked();
  await expect(page.getByText(healthyRunId!.slice(0, 16), { exact: false })).toBeVisible();
  await expect(page.getByText(failedRunId!.slice(0, 16), { exact: false })).toBeVisible();
  await expect(page.getByText('journey-hello@1.0.0', { exact: true })).toBeVisible();
  await expect(page.getByText('journey-fails@1.0.0', { exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Status', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Started At', exact: true })).toBeVisible();
  await expect(page.getByText('SUCCESS', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('FAILED', { exact: true }).first()).toBeVisible();
});

test('selected Workflow and Studio expose successful and catalogued failed run details @S-348.4', async ({ page }) => {
  test.skip(!['all', 'workflow-studio'].includes(process.env.KB_STUDIO_COMPONENT_SELECTION_PROFILE ?? ''),
    'Enabled for installed profiles that select Workflow and Studio')
  expect(projectId, 'the installed project ID must be provided').toBeTruthy()
  expect(healthyRunId, 'the installed Workflow run must provide a successful run ID').toBeTruthy()
  expect(failedRunId, 'the installed Workflow run must provide a failed run ID').toBeTruthy()

  await openWorkflowRuns(page, projectId!)
  await page.goto(`${GATEWAY}/p/workflows/runs/${encodeURIComponent(healthyRunId!)}`)
  await expect(page.getByRole('heading', { name: 'journey-hello', exact: true })).toBeVisible()
  await expect(page.getByLabel('Run header').getByText('SUCCESS', { exact: true })).toBeVisible()
  await page.goto(`${GATEWAY}/p/workflows/runs/${encodeURIComponent(failedRunId!)}`)
  await expect(page.getByRole('heading', { name: 'journey-fails', exact: true })).toBeVisible()
  await expect(page.getByLabel('Run header').getByText('FAILED', { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Logs', exact: true }).click()
  await expect(page.getByText('Deliberate failure', { exact: false }).last()).toBeVisible()
  await expect(page.getByText('Shell command exited with code 23', { exact: false }).last()).toBeVisible()
  await expect(page.getByText('journey-failure-diagnostic', { exact: false }).last()).toBeVisible()
})

test('workflow run details expose terminal status, logs, and completed step artifacts @S-021.2 @S-021.3 @S-021.4 @S-021.6', async ({ page }) => {
  test.skip(!journeyEnabled, 'Enabled by the installed Studio journey hook');
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered workflow project').toBeTruthy();
  expect(healthyRunId, 'workflow journey must provide a successful run ID').toBeTruthy();
  expect(failedRunId, 'workflow journey must provide a failed run ID').toBeTruthy();

  await openWorkflowRuns(page, projectId!);
  await page.goto(`${GATEWAY}/p/workflows/runs/${encodeURIComponent(healthyRunId!)}`);
  await expect(page.getByRole('heading', { name: 'journey-hello', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(page.getByTitle(healthyRunId!, { exact: true })).toBeVisible();
  await page.getByRole('dialog', { name: 'Run details' }).getByRole('button', { name: 'Close' }).click();
  await expect(page.getByLabel('Run header').getByText('SUCCESS', { exact: true })).toBeVisible();
  const commitArtifact = page.getByText('Studio artifact commit', { exact: true });
  await expect(commitArtifact).toBeVisible();
  await expect(commitArtifact.locator('..').getByText('"studio-artifact-visible"', { exact: true })).toBeVisible();
  const outputsArtifact = page.getByText('Studio artifact outputs', { exact: true });
  await expect(outputsArtifact).toBeVisible();
  await expect(outputsArtifact.locator('..').getByText('"commit"', { exact: true })).toBeVisible();
  await expect(outputsArtifact.locator('..').getByText('"studio-artifact-visible"', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Logs', exact: true }).click();
  await expect(page.getByLabel('Logs', { exact: true }).getByText('hello', { exact: false }).last()).toBeVisible();

  await page.goto(`${GATEWAY}/p/workflows/runs/${encodeURIComponent(failedRunId!)}`);
  await expect(page.getByRole('heading', { name: 'journey-fails', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(page.getByTitle(failedRunId!, { exact: true })).toBeVisible();
  await page.getByRole('dialog', { name: 'Run details' }).getByRole('button', { name: 'Close' }).click();
  await expect(page.getByLabel('Run header').getByText('FAILED', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Logs', exact: true }).click();
  await expect(page.getByText('Deliberate failure', { exact: false }).last()).toBeVisible();
  await expect(page.getByText('Shell command exited with code 23', { exact: false }).last()).toBeVisible();
  await expect(page.getByText('journey-failure-diagnostic', { exact: false }).last()).toBeVisible();
});

test('workflow history stays scoped when another selected project has no runs @S-021.5', async ({ page }) => {
  test.skip(!journeyEnabled || !emptyProjectBPhase,
    'Runs before the selected second project receives its healthy workflow run');
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the registered workflow project').toBeTruthy();
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must identify the empty workflow project').toBeTruthy();
  expect(projectAName, 'KB_STUDIO_PROJECT_A_NAME must identify Project A in the shared selector').toBeTruthy();
  expect(projectBName, 'KB_STUDIO_PROJECT_B_NAME must identify Project B in the shared selector').toBeTruthy();
  expect(healthyRunId, 'workflow journey must provide a successful run ID').toBeTruthy();
  expect(failedRunId, 'workflow journey must provide a failed run ID').toBeTruthy();

  await openWorkflowRuns(page, projectId!);
  await page.getByText('Table', { exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Table', exact: true })).toBeChecked();
  await expect(page.getByText(healthyRunId!.slice(0, 16), { exact: false })).toBeVisible();
  await expect(page.getByText(failedRunId!.slice(0, 16), { exact: false })).toBeVisible();
  await page.getByText('Triage', { exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Triage', exact: true })).toBeChecked();
  const projectBRunList = page.waitForResponse(response =>
    response.url().includes(projectServicePath(projectBId!, 'workflow', 'runs')));
  await page.getByRole('button', { name: `Active project: ${projectAName}` }).click();
  await page.getByRole('menuitem', { name: projectBName!, exact: true }).click();
  expect((await projectBRunList).ok()).toBe(true);
  await expect(page.getByText('No runs found', { exact: true })).toBeVisible();
  await expect(page.getByText(`#${healthyRunId!.slice(-6)}`, { exact: true })).toHaveCount(0);
  await expect(page.getByText(`#${failedRunId!.slice(-6)}`, { exact: true })).toHaveCount(0);
});

test('workflow run detail follows the shared project selection @S-021.7', async ({ page }) => {
  test.skip(!journeyEnabled || !emptyProjectBPhase,
    'Enabled when the installed workflow journey has Project A data and an empty Project B');
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify Project A').toBeTruthy();
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must identify Project B').toBeTruthy();
  expect(projectAName, 'KB_STUDIO_PROJECT_A_NAME must identify Project A in the shared selector').toBeTruthy();
  expect(projectBName, 'KB_STUDIO_PROJECT_B_NAME must identify Project B in the shared selector').toBeTruthy();
  expect(healthyRunId, 'the installed workflow journey must provide a successful Project A run').toBeTruthy();

  await openWorkflowRuns(page, projectId!);
  const projectARun = page.waitForResponse(response =>
    response.url().includes(projectServicePath(projectId!, 'workflow', `runs/${encodeURIComponent(healthyRunId!)}`)));
  await page.goto(`${GATEWAY}/p/workflows/runs/${encodeURIComponent(healthyRunId!)}`);
  const runEnvelope = await (await projectARun).json();
  const runName = runEnvelope.data?.run?.name ?? runEnvelope.data?.name;
  expect(typeof runName).toBe('string');
  await expect(page.getByRole('heading', { name: runName, exact: true })).toBeVisible();

  const projectBRun = page.waitForResponse(response =>
    response.url().includes(projectServicePath(projectBId!, 'workflow', `runs/${encodeURIComponent(healthyRunId!)}`)));
  await page.getByRole('button', { name: `Active project: ${projectAName}` }).click();
  await page.getByRole('menuitem', { name: projectBName!, exact: true }).click();
  expect((await projectBRun).ok()).toBe(false);
  await expect(page.getByRole('status', { name: 'Loading project data' })).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByText('Workflow run not found.', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: runName, exact: true })).toHaveCount(0);
});
