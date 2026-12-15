import { test, expect, type WebSocketRoute } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

test('stream follows until the reader scrolls away @S-364.26', async ({ page }) => {
  let socket: WebSocketRoute | undefined;
  const now = '2026-12-15T10:00:00Z';
  const turn = { id: 'assistant-a', type: 'assistant', sequence: 2, startedAt: now,
    completedAt: null, status: 'streaming', metadata: { agentId: 'orchestrator' }, steps: [] };
  await page.route(/\/plugins\/agents\//, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat', agentId: 'orchestrator' }], total: 1 } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => { socket = ws; });
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  await expect.poll(() => !!socket).toBe(true);
  const delta = (value: unknown) => socket!.send(JSON.stringify({ type: 'turn:delta', timestamp: 1, payload: { sessionId: 'chat-a', delta: value } }));
  delta({ kind: 'turn:created', seq: 1, turn });
  const content = Array.from({ length: 100 }, (_, i) => 'Paragraph ' + i).join('\n\n');
  delta({ kind: 'turn:step:appended', seq: 2, turnId: turn.id, step: { id: 'text-a', type: 'text', timestamp: now, role: 'assistant', content } });
  const bottom = () => page.getByText('Paragraph 99', { exact: true }).evaluate(el => {
    let parent = el.parentElement;
    while (parent && getComputedStyle(parent).overflowY !== 'auto') parent = parent.parentElement;
    return parent ? parent.scrollHeight - parent.clientHeight - parent.scrollTop : Infinity;
  });
  await expect.poll(bottom).toBeLessThan(5);
  await page.getByText('Paragraph 99', { exact: true }).evaluate(el => {
    let parent = el.parentElement;
    while (parent && getComputedStyle(parent).overflowY !== 'auto') parent = parent.parentElement;
    if (parent) parent.scrollTop = 100;
  });
  const jump = page.getByRole('button', { name: 'Jump to latest' });
  await expect(jump).toBeVisible();
  const readingPosition = () => page.getByText('Paragraph 99', { exact: true }).evaluate(el => {
    let parent = el.parentElement;
    while (parent && getComputedStyle(parent).overflowY !== 'auto') parent = parent.parentElement;
    return parent?.scrollTop;
  });
  const position = await readingPosition();
  delta({ kind: 'turn:step:appended', seq: 3, turnId: turn.id, step: { id: 'text-b', type: 'text', timestamp: now, role: 'assistant', content: 'Latest paragraph' } });
  await expect(page.getByText('Latest paragraph')).toHaveCount(1);
  expect(await readingPosition()).toBe(position);
  await expect.poll(bottom).toBeGreaterThan(100);
  await jump.click();
  await expect(jump).toHaveCount(0);
  await expect.poll(bottom).toBeLessThan(5);
});
