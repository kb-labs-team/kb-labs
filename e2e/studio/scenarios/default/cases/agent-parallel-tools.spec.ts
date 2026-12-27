import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

test('parallel searches retain independent results after reload @S-364.29', async ({ page }) => {
  test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured tool-calling provider and a disposable chat');
  test.setTimeout(120_000);
  await openInstalledStudio(page, '/p/agent');
  await page.getByText('New chat', { exact: true }).first().click();
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Run exactly two grep_search calls in parallel, one for each pattern: search for "export" and search for "function". Use no other tools.');
  await composer.press('Enter');
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(2, { timeout: 90000 });
  const results = new Map<string, string>();
  for (const phase of ['initial', 'reloaded']) {
    if (phase === 'reloaded') await page.reload();
    await page.getByRole('button', { name: /2 actions/ }).click();
    for (const pattern of ['export', 'function']) {
      const row = page.getByText(pattern, { exact: true }).locator('..');
      const action = row.getByRole('button', { name: /Grep.*\d+ms/ });
      await expect(action).toHaveCount(1);
      await action.click();
      const output = row.locator('pre');
      await expect(output).toContainText(pattern);
      if (phase === 'initial') results.set(pattern, await output.innerText());
      else await expect(output).toHaveText(results.get(pattern)!);
    }
  }
});
