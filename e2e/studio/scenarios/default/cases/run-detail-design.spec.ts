import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

const projectId = process.env.KB_STUDIO_PROJECT_ID;
const successfulRunId = process.env.KB_STUDIO_PROJECT_A_HEALTHY_RUN_ID;
const failedRunId = process.env.KB_STUDIO_DIAGNOSTIC_RUN_ID;

test('live workflow run exposes its result and execution views @S-021.8 @S-021.9', async ({ page }) => {
  test.skip(!projectId || !successfulRunId, 'Requires a registered successful workflow run fixture');
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!);
  await openInstalledStudio(page, `/p/workflows/runs/${encodeURIComponent(successfulRunId!)}`);
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Execution' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Artifacts' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Logs' })).toBeVisible();
  await page.getByRole('tab', { name: 'Execution' }).click();
  await expect(page.getByText('Pipeline', { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Graph' })).toBeVisible();
  await page.getByRole('tab', { name: 'Logs' }).click();
  await expect(page.getByText('hello', { exact: false }).last()).toBeVisible();
});

test('live failed workflow run keeps its failure and logs reachable @S-021.11', async ({ page }) => {
  test.skip(!projectId || !failedRunId, 'Requires a registered failed workflow run fixture');
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!);
  await openInstalledStudio(page, `/p/workflows/runs/${encodeURIComponent(failedRunId!)}`);
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Logs' })).toBeVisible();
  await page.getByRole('tab', { name: 'Logs' }).click();
  await expect(page.getByText('Shell command failed with exit code 23', { exact: false }).last()).toBeVisible();
  await expect(page.getByText('journey-failure-diagnostic', { exact: false }).last()).toBeVisible();
});
