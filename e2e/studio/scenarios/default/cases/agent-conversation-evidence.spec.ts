import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

test('ordinary answers finish directly and project explanations show evidence @S-364.20', async ({ page }) => {
  test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured provider and a disposable chat');
  test.setTimeout(120_000);
  await openInstalledStudio(page, '/p/agent');
  await page.getByText('New chat', { exact: true }).first().click();
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Tell me a short story about a cat.');
  await composer.press('Enter');
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(2, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0, { timeout: 60_000 });

  await expect(page.getByRole('button', { name: /\d+ actions?\b/ })).toHaveCount(0);
  await expect(page.locator('.kb-md').last()).toContainText(/cat/i);
  await composer.fill('Read package.json and tell me its name, citing the file you read.');
  await composer.press('Enter');
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(4, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: /1 action/ })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: /1 action/ }).click();
  await expect(page.getByRole('button', { name: /Copy path .*package\.json/ })).toBeVisible();
});
