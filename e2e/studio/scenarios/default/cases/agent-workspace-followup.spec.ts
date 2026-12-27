import { test, expect } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

const liveAgent = process.env.KB_TEST_LIVE_AGENT === '1';

test.beforeEach(async ({ request }) => {
  test.skip(!liveAgent, 'Requires KB_TEST_LIVE_AGENT=1 and a prepared live Agents project');
  const plugins = await readStudioRegistry(request);
  expect(plugins.some(plugin => plugin.pluginId === '@kb-labs/agents' || plugin.pluginId === 'agents'),
    'Expected @kb-labs/agents to be installed in the live Studio registry').toBe(true);
});

test('a new chat uses the selected workspace once, including after reload @S-367.7', async ({ page }) => {
  test.setTimeout(150000);
  await openInstalledStudio(page, '/p/agent');
  const workspace = page.getByRole('button', { name: 'Workspace settings' });
  await expect(workspace).toContainText('Current branch');
  await workspace.click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree', { exact: true }).click();
  await page.getByLabel('Source ref').fill('main');
  await workspace.click();

  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Reply with OK. Do not edit files.');
  const firstRequestPromise = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/plugins/agents/run'));
  await composer.press('Enter');
  const firstRequest = await firstRequestPromise;
  const firstBody = firstRequest.postDataJSON() as Record<string, unknown>;
  expect(firstBody.workspace).toEqual({ mode: 'worktree', sourceRef: 'main' });
  await expect(page).toHaveURL(/session=/);
  const sessionId = new URL(page.url()).searchParams.get('session');
  expect(sessionId).toBeTruthy();
  await expect(workspace).toHaveCount(0);

  const copies = page.getByRole('button', { name: 'Copy message' });
  await expect(copies).toHaveCount(2, { timeout: 60000 });
  await page.reload();
  await expect(copies).toHaveCount(2);
  await expect(composer).toBeVisible();
  await expect(workspace).toHaveCount(0);
  await composer.fill('Reply with OK again. Do not edit files.');
  const followupRequestPromise = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/plugins/agents/run'));
  await composer.press('Enter');
  const followupBody = (await followupRequestPromise).postDataJSON() as Record<string, unknown>;
  expect(followupBody.sessionId).toBe(sessionId);
  expect(followupBody.workspace).toBeUndefined();

  await expect(copies).toHaveCount(4, { timeout: 60000 });
  await page.getByRole('button', { name: 'New chat' }).click();
  await expect(workspace).toContainText('Current branch');
});
