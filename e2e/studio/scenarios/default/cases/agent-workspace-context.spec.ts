import { test, expect } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  expect(plugins.some(plugin => plugin.pluginId === '@kb-labs/agents' || plugin.pluginId === 'agents'),
    'Expected @kb-labs/agents to be installed in the live Studio registry').toBe(true);
});

test('workspace and tool access choices are explicit before sending @S-367.3 @S-369.1', async ({ page }) => {
  await openInstalledStudio(page, '/p/agent');
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Workspace' }).getByRole('radio', { name: 'Isolated worktree', exact: true })).toBeChecked();
  await expect(page.getByText('Changes will be made in an isolated worktree.')).toBeVisible();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Ask', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByRole('radio', { name: 'Ask', exact: true })).toBeChecked();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Auto', { exact: true })).toBeVisible();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Full access', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByRole('radio', { name: 'Full access', exact: true })).toBeChecked();
  await expect(page.getByText('Hard restrictions still apply.')).toBeVisible();
});
