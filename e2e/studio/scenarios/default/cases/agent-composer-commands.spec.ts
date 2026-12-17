import { test, expect, type Page } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

async function openComposer(page: Page, existing = false, commands?: { name: string; description: string; kind: string; target?: string }[]) {
  const calls: string[] = [];
  await page.route(/\/plugins\/agents\//, async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET') calls.push(path);
    if (commands && path.endsWith('/commands')) return route.fulfill({ json: { commands } });
    if (path.endsWith('/skills')) return route.fulfill({ json: { skills: [
      { name: 'review', description: 'Review changes', enabled: true },
      { name: 'disabled', description: 'Disabled skill', enabled: false },
    ] } });
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat' }], total: 1 } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    if (path.endsWith('/settings')) return route.fulfill({ json: { modelSettings: { tier: 'auto', effort: 'default' } } });
    if (path.endsWith('/context')) return route.fulfill({ json: {
      sources: [], totalTokens: 1000, modelWindowTokens: 10000, cache: { status: 'unknown' },
    } });
    if (path.endsWith('/compaction')) return route.fulfill({ json: {
      proposalId: 'proposal-1', summary: 'Preserve the review findings', beforeTokens: 1000, afterTokens: 400,
    } });
    if (path.endsWith('/compaction/proposal-1')) return route.fulfill({ json: { applied: true } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => {
    ws.send(JSON.stringify({ type: 'conversation:snapshot', timestamp: 1, payload: {
      sessionId: 'chat-a', completedTurns: [], activeTurns: [], pendingMessages: [], queueRevision: 0,
      totalTurns: 0, seq: 0, timestamp: '2026-12-15T10:00:00Z',
    } }));
  });
  await openInstalledStudio(page, existing ? '/p/agent?session=chat-a' : '/p/agent');
  return calls;
}

test('composer discovers commands and skills without sending @S-364.37', async ({ page }) => {
  const calls = await openComposer(page);
  const composer = page.getByPlaceholder('Message the agent...');
  await expect(composer).toBeVisible();
  await expect(page.getByRole('button', { name: 'Workspace settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Add to conversation' }).click();
  await expect(page.getByRole('menuitem', { name: 'Attach files' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Commands' }).click();
  await expect(composer).toHaveValue('/');
  await expect(page.getByRole('group', { name: 'Commands' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Skills' }).getByRole('option', { name: /review/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /disabled/ })).toHaveCount(0);
  await composer.fill('/plan');
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Remove plan mode' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove plan mode' }).click();
  await composer.fill('/rev');
  await composer.press('ArrowDown');
  await composer.press('Enter');
  await expect(composer).toHaveValue('$review ');
  await composer.fill('/');
  await composer.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Composer suggestions' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Model settings' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tool access' })).toBeVisible();
  expect(calls.filter(p => p.endsWith('/run'))).toHaveLength(0);
});

test('existing chat keeps attachments and hides workspace choice @S-364.37', async ({ page }) => {
  await openComposer(page, true);
  await expect(page.getByPlaceholder('Message the agent...')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Workspace settings' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Add to conversation' }).click();
  await expect(page.getByRole('menuitem', { name: 'Attach files' })).toBeVisible();
});

test('narrow composer controls remain visible and do not overlap @S-364.37', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 740 });
  await openComposer(page, true);
  const access = page.getByRole('button', { name: 'Tool access' });
  const model = page.getByRole('button', { name: 'Model settings' });
  const context = page.getByRole('button', { name: 'Context inspector' });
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

test('help and compaction use the composer command registry @S-364.37 @S-364.36', async ({ page }) => {
  const calls = await openComposer(page, true);
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('/help');
  await composer.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Composer commands' })).toBeVisible();
  await page.keyboard.press('Escape');
  await composer.fill('/compact');
  await composer.press('Enter');
  await expect(composer).toHaveValue('/compact ');
  await composer.fill('/compact Preserve findings');
  await composer.press('Enter');
  const inspector = page.getByRole('dialog', { name: 'Context inspector' });
  await expect(inspector.getByLabel('Compaction instructions')).toHaveValue('Preserve findings');
  await expect(inspector.getByText('Preserve the review findings')).toBeVisible();
  await inspector.getByRole('button', { name: 'Apply compaction' }).click();
  await expect(inspector.getByText('Preserve the review findings')).toHaveCount(0);
  expect(calls.filter(p => p.endsWith('/run'))).toHaveLength(0);
  expect(calls.filter(p => p.endsWith('/compaction/proposal-1'))).toHaveLength(1);
});

test('registered command aliases appear in help and invoke their action locally @S-364.35', async ({ page }) => {
  const calls = await openComposer(page, true, [
    { name: 'help', description: 'List available commands', kind: 'client' },
    { name: 'plan', description: 'Switch to planning mode', kind: 'client' },
    { name: 'execute', description: 'Switch to execution mode', kind: 'client' },
    { name: 'worktree', description: 'Choose a workspace for a new chat', kind: 'client' },
    { name: 'outline', description: 'Draft an implementation outline', kind: 'client', target: 'plan' },
  ]);
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('/');
  const commands = page.getByRole('group', { name: 'Commands' });
  await expect(commands.getByRole('option', { name: /\/outline/ })).toContainText('Draft an implementation outline');
  await expect(commands.getByRole('option', { name: /\/worktree/ })).toHaveCount(0);
  await commands.getByRole('option', { name: /\/help/ }).click();
  const help = page.getByRole('dialog', { name: 'Composer commands' });
  await expect(help).toContainText('/outline');
  await expect(help).toContainText('Draft an implementation outline');
  await expect(help).not.toContainText('/worktree');
  await help.getByRole('button', { name: 'Close' }).click();
  await composer.fill('/out');
  await expect(commands.getByRole('option')).toHaveCount(1);
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
  const chip = page.getByRole('button', { name: 'Remove plan mode' });
  await expect(chip).toBeVisible();
  await composer.fill('/execute');
  await composer.press('Enter');
  await expect(chip).toHaveCount(0);
  expect(calls.filter(path => path.endsWith('/run'))).toHaveLength(0);
});
