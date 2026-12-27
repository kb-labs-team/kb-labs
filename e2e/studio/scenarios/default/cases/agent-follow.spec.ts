import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

test('stream follows until the reader scrolls away @S-364.26', async ({ page }) => {
  test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured provider and a disposable chat');
  test.setTimeout(120_000);
  await openInstalledStudio(page, '/p/agent');
  await page.getByText('New chat', { exact: true }).first().click();
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Write 40 detailed paragraphs about software testing, separated by blank lines. Do not use tools.');
  await composer.press('Enter');
  const paragraphs = page.locator('.kb-md p');
  await expect(paragraphs.nth(12)).toBeAttached({ timeout: 60000 });
  await expect(paragraphs.last()).toBeInViewport();
  const jump = page.getByRole('button', { name: 'Jump to latest' });
  await expect(jump).toHaveCount(0);
  await paragraphs.last().hover();
  await page.mouse.wheel(0, -1500);
  await expect(jump).toBeVisible();
  await expect(paragraphs.last()).not.toBeInViewport();
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(2, { timeout: 90000 });
  await expect(jump).toBeVisible();
  await jump.click();
  await expect(jump).toHaveCount(0);
  await expect(paragraphs.last()).toBeInViewport();
});
