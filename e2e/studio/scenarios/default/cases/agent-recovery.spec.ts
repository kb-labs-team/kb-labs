import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

test('reload reconciles the running conversation and stops its active run @S-365.4 @S-365.6', async ({ page }) => {
  test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured tool-calling provider and a disposable chat');
  test.setTimeout(120_000);
  await openInstalledStudio(page, '/p/agent');
  await page.getByText('New chat', { exact: true }).first().click();
  await page.getByRole('button', { name: 'Tool access' }).click();
  const permissions = page.getByRole('radiogroup', { name: 'Tool access' });
  await permissions.getByText('Full access', { exact: true }).click();
  await expect(permissions.getByRole('radio', { name: 'Full access', exact: true })).toBeChecked();

  const task = 'Run the shell command "sleep 30" exactly once, then report that it finished.';
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill(task);
  await composer.press('Enter');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible({ timeout: 60_000 });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(task, { exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText(task, { exact: true })).toHaveCount(1);
});
