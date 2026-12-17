import { test, expect, type WebSocketRoute } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

test('ordinary answers finish directly and project explanations show evidence @S-364.20', async ({ page }) => {
  const now = '2026-12-15T10:00:00Z';
  let socket: WebSocketRoute | undefined;
  let seq = 0;
  let count = 0;
  await page.route(/\/plugins\/agents\//, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'Chat', agentId: 'orchestrator' }], total: 1 } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    if (path.endsWith('/run') && request.method() === 'POST') {
      const body = request.postDataJSON() as { task: string; clientId: string };
      count++;
      return route.fulfill({ json: { sessionId: 'chat-a', runId: 'run-' + count, userTurn: {
        id: 'user-' + count, type: 'user', sequence: count * 2 - 1, startedAt: now, completedAt: now,
        status: 'completed', metadata: { agentId: 'user', clientId: body.clientId },
        steps: [{ id: 'user-text-' + count, type: 'text', timestamp: now, role: 'user', content: body.task }],
      } } });
    }
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => {
    socket = ws;
    ws.send(JSON.stringify({ type: 'conversation:snapshot', timestamp: 1, payload: {
      sessionId: 'chat-a', completedTurns: [], activeTurns: [], pendingMessages: [],
      queueRevision: 0, totalTurns: 0, seq: 0, timestamp: now,
    } }));
  });
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  await expect.poll(() => !!socket).toBe(true);
  const emit = (delta: Record<string, unknown>) => socket!.send(JSON.stringify({
    type: 'turn:delta', timestamp: 1, payload: { sessionId: 'chat-a', delta: { ...delta, seq: ++seq } },
  }));
  const start = (id: string, sequence: number) => emit({ kind: 'turn:created', turn: {
    id, type: 'assistant', sequence, startedAt: now, completedAt: null, status: 'streaming',
    metadata: { agentId: 'orchestrator' }, steps: [],
  } });
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Tell me a short story');
  await composer.press('Enter');
  await expect.poll(() => count).toBe(1);
  start('assistant-1', 2);
  emit({ kind: 'turn:step:appended', turnId: 'assistant-1', step: {
    id: 'text-1', type: 'text', timestamp: now, role: 'assistant', content: 'Once there was a cat.',
  } });
  emit({ kind: 'turn:status', turnId: 'assistant-1', status: 'completed', completedAt: now });
  await expect(page.getByText('Once there was a cat.')).toHaveCount(1);
  socket!.send(JSON.stringify({ type: 'run:completed', timestamp: 1, payload: {
    runId: 'run-1', success: true, summary: 'Once there was a cat.', durationMs: 1, seq,
  } }));
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /1 action/ })).toHaveCount(0);

  await composer.fill('Explain project architecture');
  await composer.press('Enter');
  await expect.poll(() => count).toBe(2);
  start('assistant-2', 4);
  emit({ kind: 'turn:step:appended', turnId: 'assistant-2', step: {
    id: 'tool-2', type: 'tool_use', timestamp: now, toolName: 'fs_read', input: { path: 'src/service.ts' }, status: 'done',
  } });
  emit({ kind: 'turn:step:appended', turnId: 'assistant-2', step: {
    id: 'text-2', type: 'text', timestamp: now, role: 'assistant', content: 'The service routes requests.',
  } });
  emit({ kind: 'turn:status', turnId: 'assistant-2', status: 'completed', completedAt: now });
  await expect(page.getByText('The service routes requests.')).toBeVisible();
  await page.getByRole('button', { name: /1 action/ }).click();
  await expect(page.getByText(/src\/service.ts/)).toBeVisible();
});
