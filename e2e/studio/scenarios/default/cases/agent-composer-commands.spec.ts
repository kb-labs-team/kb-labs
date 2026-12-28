import { test, expect } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  expect(plugins.some(p => ['@kb-labs/agents', 'agents'].includes(p.pluginId))).toBe(true);
});

test('composer discovers commands without sending @S-364.35 @S-364.37', async ({ page }) => {
  const runs: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/plugins/agents/run')) runs.push(request.url());
  });
  await openInstalledStudio(page, '/p/agent');
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const composer = page.getByPlaceholder('Message the agent...');
  await expect(composer).toBeVisible();
  await expect(page.getByRole('button', { name: 'Workspace settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Add to conversation' }).click();
  await expect(page.getByRole('menuitem', { name: 'Attach files' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Commands' }).click();
  await expect(composer).toHaveValue('/');
  await expect(page.getByRole('group', { name: 'Commands' })).toBeVisible();
  await composer.fill('/plan');
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Remove plan mode' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove plan mode' }).click();
  await composer.fill('/');
  await composer.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Composer suggestions' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Model settings' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tool access' })).toBeVisible();
  await composer.fill('/help');
  await composer.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Composer commands' })).toContainText('/plan');
  expect(runs).toHaveLength(0);
});

test('narrow composer controls remain visible and do not overlap @S-364.37', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 740 });
  await openInstalledStudio(page, '/p/agent');
  const navTrigger = page.getByTestId('studio-context-trigger');
  await expect(navTrigger).toBeVisible();
  await navTrigger.click();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(page.getByTestId('studio-context-drawer-body')).toBeHidden();
  const access = page.getByRole('button', { name: 'Tool access' });
  const model = page.getByRole('button', { name: 'Model settings' });
  const context = page.getByRole('button', { name: 'Workspace settings' });
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await expect(access).toContainText('Ask');
  const boxes = await Promise.all([access, model, context, send].map(async control => {
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(500);
    return box!;
  }));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      expect(a.x + a.width <= b.x || b.x + b.width <= a.x ||
        a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
    }
  }
});
