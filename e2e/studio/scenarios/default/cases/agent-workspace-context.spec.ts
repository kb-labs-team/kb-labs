import { test, expect, type Page } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

async function controls(page: Page) {
  const calls: { path: string; body: unknown }[] = [];
  await page.route(/\/plugins\/agents\//, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET') calls.push({ path, body: req.postDataJSON() });
    if (path.endsWith('/run')) return route.fulfill({ status: 500, json: { error: 'Fixture stopped execution' } });
    if (path.endsWith('/diff')) return route.fulfill({ json: {
      workspaceId: 'worktree-1', baseCommit: 'abc123', changedFiles: ['src/example.ts'], diff: '+ changed',
    } });
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [
      { id: 'workspace-chat', name: 'Workspace chat', agentId: 'orchestrator', lastActivityAt: '2026-12-15T10:00:00Z' },
      { id: 'other-chat', name: 'Other chat', agentId: 'orchestrator', lastActivityAt: '2026-12-15T10:00:00Z' },
    ] } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    if (path.endsWith('/settings')) return route.fulfill({ json: { modelSettings: { tier: 'auto', effort: 'default' } } });
    return route.fulfill({ json: { sessions: [], total: 0 } });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => ws.send(JSON.stringify({
    type: 'conversation:snapshot', timestamp: 1, payload: { sessionId: 'workspace-chat', completedTurns: [],
      activeTurns: [], pendingMessages: [], queueRevision: 0, totalTurns: 0, seq: 0, timestamp: '2026-12-15T10:00:00Z' },
  })));
  await openInstalledStudio(page, '/p/agent?session=workspace-chat');
  return { calls };
}

test('workspace and tool access are explicit before sending @S-367.3 @S-369.1', async ({ page }) => {
  await controls(page);
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Workspace' }).getByRole('radio', { name: 'Isolated worktree', exact: true })).toBeChecked();
  await expect(page.getByText('Changes will be made in an isolated worktree.')).toBeVisible();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Ask', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByRole('radio', { name: 'Ask', exact: true })).toBeChecked();
  await expect(page.getByText('Writes require explicit permission.')).toBeVisible();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Full', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByRole('radio', { name: 'Full', exact: true })).toBeChecked();
  await expect(page.getByText('Hard restrictions still apply.')).toBeVisible();
});

test('run requests omit local workspace and send explicit worktree policy @S-367.3 @S-369.1', async ({ page }) => {
  const fixture = await controls(page);
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Check request');
  await composer.press('Enter');
  await expect.poll(() => fixture.calls.filter(c => c.path.endsWith('/run')).length).toBe(1);
  const first = fixture.calls.find(c => c.path.endsWith('/run'))!.body as Record<string, unknown>;
  expect(first.workspace).toBeUndefined();
  expect(first.toolPolicy).toEqual({ mode: 'ask' });
  await expect(composer).toHaveValue('Check request');
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Workspace' }).getByRole('radio', { name: 'Isolated worktree', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await composer.press('Enter');
  await expect.poll(() => fixture.calls.filter(c => c.path.endsWith('/run')).length).toBe(2);
  const second = fixture.calls.filter(c => c.path.endsWith('/run'))[1]!.body as Record<string, unknown>;
  expect(second.workspace).toEqual({ mode: 'worktree' });
});

test('workspace and access reset when switching chats @S-367.3 @S-369.1', async ({ page }) => {
  await controls(page);
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Workspace' }).getByRole('radio', { name: 'Isolated worktree', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Full', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByRole('radio', { name: 'Full', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('button', { name: 'Other chat', exact: true }).click();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await expect(page.getByRole('radio', { name: 'Current checkout' })).toBeChecked();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await expect(page.getByRole('radio', { name: 'Ask', exact: true })).toBeChecked();
});
