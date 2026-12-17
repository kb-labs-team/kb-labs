import { test, expect } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test('a new chat selects its workspace once, including after reload @S-367.7', async ({ page, request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
  const id = 'chat-isolated';
  const startedAt = '2026-12-16T10:00:00Z';
  const requests: Record<string, unknown>[] = [];
  await page.route(/\/plugins\/agents\//, route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/run')) {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { runId: 'run-' + requests.length, sessionId: id, status: 'started', startedAt,
        userTurn: { id: 'user-' + requests.length, type: 'user', sequence: requests.length, startedAt,
          completedAt: startedAt, status: 'completed', metadata: { agentId: 'user' },
          steps: [{ id: 'text', type: 'text', role: 'user', timestamp: startedAt, content: requests.at(-1)?.task }] } } });
    }
    if (path.endsWith('/sessions')) {
      const sessions = requests.length ? [{ id, name: 'Isolated chat', agentId: 'orchestrator' }] : [];
      return route.fulfill({ json: { sessions, total: sessions.length } });
    }
    if (path.endsWith('/turns')) { return route.fulfill({ json: { turns: [], total: 0 } }); }
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, socket => socket.send(JSON.stringify({
    type: 'conversation:snapshot', timestamp: 1, payload: { sessionId: id, completedTurns: [], activeTurns: [],
      pendingMessages: [], queueRevision: 0, totalTurns: 0, seq: 0, timestamp: startedAt },
  })));
  await openInstalledStudio(page, '/p/agent');
  const workspace = page.getByRole('button', { name: 'Workspace settings' });
  await expect(workspace).toContainText('Current branch');
  await workspace.click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree').click();
  await page.getByLabel('Source ref').fill('main');
  await workspace.click();
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Edit the file');
  await composer.press('Enter');
  await expect(page).toHaveURL(/session=chat-isolated/);
  expect(requests[0]?.workspace).toEqual({ mode: 'worktree', sourceRef: 'main' });
  await expect(workspace).toHaveCount(0);
  await page.reload();
  await expect(composer).toBeVisible();
  await expect(workspace).toHaveCount(0);
  await composer.fill('Inspect the same file');
  await composer.press('Enter');
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]?.sessionId).toBe(id);
  expect(requests[1]?.workspace).toBeUndefined();
  await page.getByRole('button', { name: 'New chat' }).click();
  await expect(workspace).toContainText('Current branch');
});
