import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

const runId = 'run-detail-design-fixture';

type FixtureState = 'success' | 'failed' | 'running' | 'approval' | 'no-artifacts';
function fixture(state: FixtureState) {
  const step = (id: string, name: string, status: string, output: Record<string, unknown> = {}) => ({
    id, name, status, outputs: output,
    spec: { id, summary: name, artifacts: state === 'success' && id === 'step-report' ? {
      report: { type: 'json', label: 'Report JSON', source: 'steps.step-report.outputs.report' },
      complete: { type: 'json', label: 'Complete outputs JSON', source: 'steps.step-report.outputs' },
      missing: { type: 'json', label: 'Missing JSON', source: 'steps.step-report.outputs.missing' },
    } : undefined },
    ...(status === 'failed' ? { error: { message: 'Fixture failure reason' } } : {}),
  });
  const steps = state === 'failed'
    ? [step('step-prepare', 'Prepare report', 'success', { stdout: 'Prepared' }), step('step-fail', 'Publish report', 'failed')]
    : state === 'running'
      ? [step('step-running', 'Build report', 'running')]
      : state === 'approval'
        ? [step('step-approval', 'Approve report', 'waiting_approval')]
        : [step('step-report', 'Build report', 'success', { report: { title: 'Run report', count: 3 }, stdout: 'Report captured' }), step('step-done', 'Finish run', 'success', { stdout: 'Finished' })];
  return { run: { id: runId, name: 'design-fixture', version: 1, status: state === 'failed' ? 'failed' : state === 'running' ? 'running' : state === 'approval' ? 'running' : 'success', startedAt: '2026-12-15T10:00:00.000Z', finishedAt: state === 'running' || state === 'approval' ? undefined : '2026-12-15T10:00:04.000Z', durationMs: 4000, jobs: [{ id: 'job-main', jobName: 'main', status: state === 'failed' ? 'failed' : state === 'running' ? 'running' : state === 'approval' ? 'waiting_approval' : 'success', steps }] } };
}
async function openFixture(page: import('@playwright/test').Page, state: FixtureState) {
  await page.route('**/api/v1/projects/*/workflow/runs/' + runId, route => route.fulfill({ json: fixture(state) }));
  await openInstalledStudio(page, `/p/workflows/runs/${runId}`);
}

test('run overview selects steps and shows captured output @S-021.8', async ({ page }) => {
  await openFixture(page, 'no-artifacts');
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Build report' })).toBeVisible();
  await expect(page.getByLabel('Selected step result').getByText('Report captured')).toBeVisible();
  await page.getByRole('button', { name: /Finish run/ }).click();
  await expect(page.getByText('Finished')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Result Metrics' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Artifacts' }).click();
  await expect(page.getByText('No declared artifacts')).toBeVisible();
  const logs = page.getByRole('button', { name: 'View run logs' });
  await expect(logs).toBeVisible();
  const description = page.getByText('Captured step output is not a published artifact.');
  const bottom = await description.evaluate(el => el.getBoundingClientRect().bottom);
  expect(await logs.evaluate(el => el.getBoundingClientRect().top) - bottom).toBeGreaterThanOrEqual(8);
  const labels = page.getByText(/· captured output$/);
  await expect(labels).toHaveCount(2);
  for (const label of await labels.all()) {
    expect(await label.evaluate(el => (el.nextElementSibling?.getBoundingClientRect().top ?? 0)
      - el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(8);
  }
});

test('execution switches between Pipeline and Graph, and Logs remains available @S-021.9', async ({ page }) => {
  await openFixture(page, 'success');
  await page.getByRole('tab', { name: 'Execution' }).click();
  await expect(page.getByText('Pipeline', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Build report/ }).click();
  await page.getByRole('button', { name: 'Open step details' }).click();
  await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByText('Graph', { exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Graph' })).toBeChecked();
  const graph = page.getByRole('region', { name: /Execution graph for/ });
  await expect(graph).toBeVisible();
  await graph.locator('.react-flow__node').first().click();
  await expect(page.getByText('Build report', { exact: true }).last()).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  const fitView = page.getByRole('button', { name: /fit view/i });
  await expect(fitView).toBeVisible();
  await fitView.click();
  await page.getByRole('tab', { name: 'Logs' }).click();
  await expect(page.getByLabel('Logs', { exact: true }).getByText('Report captured')).toBeVisible();
});

test('artifacts can be previewed and downloaded as JSON @S-021.10', async ({ page }) => {
  await openFixture(page, 'success');
  await page.getByRole('tab', { name: 'Artifacts' }).click();
  const artifactPanel = page.getByRole('tabpanel').filter({ hasText: 'From Build report' });
  await expect(artifactPanel.getByText('Report JSON', { exact: true })).toBeVisible();
  await expect(artifactPanel.getByText('Complete outputs JSON', { exact: true })).toBeVisible();
  await expect(artifactPanel.getByText('From Build report', { exact: true })).toHaveCount(3);
  await expect(artifactPanel.getByText(/Source unavailable: steps.step-report.outputs.missing/)).toBeVisible();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download JSON' }).first().click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/report-json\.json$/);
});

test('running step exposes its live state in Overview @S-021.11', async ({ page }) => {
  await openFixture(page, 'running');
  await expect(page.getByText('Waiting for output…', { exact: true })).toBeVisible();
});

test('pending approval exposes review action and stays undecided @S-021.11', async ({ page }) => {
  await openFixture(page, 'approval');
  await expect(page.getByRole('button', { name: 'Review & Decide' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Logs' })).toBeVisible();
});

test('failed run foregrounds reason and keeps logs reachable @S-021.11', async ({ page }) => {
  await openFixture(page, 'failed');
  await page.getByRole('button', { name: /Publish report/ }).click();
  await expect(page.getByRole('alert')).toContainText('Fixture failure reason');
  await page.getByRole('tab', { name: 'Logs' }).click();
  await expect(page.getByText('Fixture failure reason', { exact: false }).last()).toBeVisible();
});
