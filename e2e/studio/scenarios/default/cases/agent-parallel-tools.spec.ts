import { test, expect, type WebSocketRoute } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

test('parallel searches retain independent results after reload @S-364.29', async ({ page }) => {
  const timestamp = '2026-12-15T10:00:00Z';
  let socket: WebSocketRoute | undefined;
  let completed = false;
  const first = { id: 'first', toolCallId: 'first', type: 'tool_use', timestamp, toolName: 'grep_search', input: { pattern: 'alpha' }, status: 'pending' };
  const second = { ...first, id: 'second', toolCallId: 'second', input: { pattern: 'beta' } };
  const turn = { id: 'assistant-a', type: 'assistant', sequence: 2, startedAt: timestamp, completedAt: null, status: 'streaming', metadata: { agentId: 'orchestrator' }, steps: [] };
  const finalSteps = [
    { ...first, status: 'done', success: true, output: 'alpha result', durationMs: 1200 },
    { ...second, status: 'done', success: false, output: 'beta failure', durationMs: 100 },
  ];
  await page.route(/\/plugins\/agents\//, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat', agentId: 'orchestrator' }], total: 1 } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: completed ? [{ ...turn, status: 'completed', completedAt: timestamp, steps: finalSteps }] : [], total: completed ? 1 : 0 } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => { socket = ws; });
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  await expect.poll(() => !!socket).toBe(true);
  const delta = (value: unknown) => socket!.send(JSON.stringify({ type: 'turn:delta', timestamp: 1, payload: { sessionId: 'chat-a', delta: value } }));
  delta({ kind: 'turn:created', seq: 1, turn });
  delta({ kind: 'turn:step:appended', seq: 2, turnId: turn.id, step: first });
  delta({ kind: 'turn:step:appended', seq: 3, turnId: turn.id, step: second });
  delta({ kind: 'turn:step:updated', seq: 4, turnId: turn.id, step: finalSteps[1] });
  delta({ kind: 'turn:step:updated', seq: 5, turnId: turn.id, step: finalSteps[0] });
  delta({ kind: 'turn:status', seq: 6, turnId: turn.id, status: 'completed', completedAt: timestamp });
  completed = true;
  await page.getByRole('button', { name: /2 actions/ }).click();
  await expect(page.getByText('1200ms')).toBeVisible();
  await expect(page.getByText('100ms')).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /2 actions/ }).click();
  await expect(page.getByText('1200ms')).toBeVisible();
  await expect(page.getByText('100ms')).toBeVisible();
});
