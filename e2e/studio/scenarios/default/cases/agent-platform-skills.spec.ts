import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

test('discover and disable a platform skill in a clean project @S-374.10', async ({ page }) => {
  test.skip(process.env.KB_TEST_PLATFORM_SKILLS !== '1', 'Requires an installed disposable project without project skills');
  await openInstalledStudio(page, '/p/agent');
  const settings = page.getByRole('button', { name: 'Agent settings' });
  await settings.click();
  await page.getByRole('button', { name: 'View skill kb-labs-workflow' }).click();
  const workflow = page.getByRole('dialog', { name: /kb-labs-workflow/i });
  await expect(workflow).toContainText('hello.yml');
  await expect(workflow).toContainText('kb workflow lint');
  await expect(workflow).toContainText('kb workflow runs logs');
  await workflow.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(workflow).toBeHidden();
  await page.getByRole('button', { name: 'View skill kb-labs-create-plugin' }).click();
  const dialog = page.getByRole('dialog', { name: /kb-labs-create-plugin/i });
  await expect(dialog).toContainText('npm run verify');
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(dialog).toBeHidden();
  const enabled = page.getByRole('switch', { name: 'Enable kb-labs-create-plugin' });
  await expect(enabled).toBeChecked();
  const back = page.getByRole('button', { name: 'Back to chat' });
  const composer = page.getByPlaceholder('Message the agent...').first();
  const plugin = page.getByRole('option', { name: /kb-labs-create-plugin/ });
  try {
    await enabled.click();
    await expect(enabled).not.toBeChecked();
    await back.click();
    await composer.fill('Use $kb-labs-');
    await expect(page.getByRole('option', { name: /kb-labs-workflow/ })).toBeVisible();
    await expect(plugin).toHaveCount(0);
  } finally {
    if (!(await back.isVisible())) await settings.click();
    if (!(await enabled.isChecked())) await enabled.click();
    await expect(enabled).toBeChecked();
  }
  await back.click();
  await composer.fill('Use $kb-labs-create');
  await plugin.click();
  await expect(composer).toHaveValue('Use $kb-labs-create-plugin ');
});

test('describe future paths without creating a plugin @S-472.10', async ({ page }) => {
  test.skip(process.env.KB_TEST_PLATFORM_SKILLS !== '1' || process.env.KB_TEST_LIVE_AGENT !== '1',
    'Requires a disposable installed project with an agent provider');
  test.setTimeout(150_000);
  await openInstalledStudio(page, '/p/agent');
  await page.getByText('New chat', { exact: true }).first().click();
  const composer = page.getByPlaceholder('Message the agent...').first();
  await composer.fill('How do I create a local KB Labs plugin demo with a Studio page? Include the exact path and verification commands. Advice only. Do not execute commands or change files.');
  await composer.press('Enter');
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(2, { timeout: 120_000 });
  const reply = page.locator('.kb-md').last();
  await expect(reply).toContainText('src/studio/pages/OverviewPage.tsx');
  await expect(reply).toContainText('kb scaffold run plugin demo');
  await expect(reply).toContainText('npm run verify');
});
