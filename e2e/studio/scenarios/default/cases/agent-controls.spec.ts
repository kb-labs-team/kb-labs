import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

const sessionId = 'controls-session';
const runId = 'controls-run';
const stamp = '2026-12-15T10:00:00Z';
const user = {
  id: 'user-1', type: 'user', sequence: 1, startedAt: stamp, completedAt: stamp,
  status: 'completed', metadata: { agentId: 'user' },
  steps: [{ id: 'text-1', type: 'text', timestamp: stamp, role: 'user', content: 'Inspect fixture' }],
};
const assistant = {
  id: 'assistant-1', type: 'assistant', sequence: 2, startedAt: stamp, completedAt: null,
  status: 'streaming', metadata: { agentId: 'orchestrator', runId },
  steps: [{ id: 'text-2', type: 'text', timestamp: stamp, role: 'assistant', content: 'Tool is running' }],
};

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

async function fixture(page: Page) {
  let socket: WebSocketRoute | undefined;
  let interrupted = false;
  let queueRevision = 0;
  let pendingMessages: { id: string; text: string }[] = [];
  const calls: { path: string; body: unknown; method: string }[] = [];
  await page.route(/\/plugins\/agents\//, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET') calls.push({ path, body: req.postDataJSON(), method: req.method() });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [user, assistant], total: 2 } });
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [], total: 0 } });
    if (path.endsWith('/correct')) return route.fulfill({ json: { correctionId: 'corr-1', routedTo: ['orchestrator'], reason: 'Queued', applied: false } });
    if (path.endsWith('/stop')) return route.fulfill({ json: { stopped: true, runId, finalStatus: 'stopping' } });
    if (path.includes('/queue')) {
      const body = req.postDataJSON() as { id?: string; text?: string } | null;
      let outcome = 'queued';
      if (req.method() === 'POST' && body?.id && body.text) pendingMessages.push({ id: body.id, text: body.text });
      if (req.method() === 'PATCH') {
        pendingMessages = pendingMessages.map(m => path.endsWith('/' + m.id) ? { ...m, text: body?.text ?? m.text } : m);
        outcome = 'updated';
      }
      if (req.method() === 'DELETE') {
        pendingMessages = pendingMessages.filter(m => !path.endsWith('/' + m.id));
        outcome = 'deleted';
      }
      queueRevision++;
      return route.fulfill({ json: { outcome, pendingMessages, queueRevision } });
    }
    return route.fulfill({ status: 500, json: {} });
  });
  const snapshot = () => ({
    type: 'conversation:snapshot', timestamp: 1,
    payload: { sessionId, completedTurns: [user], activeTurns: interrupted ? [] : [assistant],
      activeRunId: interrupted ? undefined : runId, recoveryStatus: interrupted ? 'interrupted' : undefined,
      pendingMessages, queueRevision, totalTurns: 2, seq: 3, timestamp: stamp },
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => { socket = ws; ws.send(JSON.stringify(snapshot())); });
  await openInstalledStudio(page, '/p/agent?session=' + sessionId);
  return {
    calls,
    interrupt: () => { interrupted = true; },
    emit: (event: unknown) => socket?.send(JSON.stringify(event)),
  };
}

test('running composer offers correction and queue for a text draft @S-364.33', async ({ page }) => {
  const run = await fixture(page);
  const composer = page.getByPlaceholder('Message the agent...');
  await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send correction', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'More message actions', exact: true })).toHaveCount(0);
  await composer.fill('Use a smaller scope');
  await page.getByRole('button', { name: 'Send correction', exact: true }).click();
  await expect(composer).toHaveValue('');
  await composer.fill('Next task');
  await page.getByRole('button', { name: 'More message actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Queue message', exact: true }).click();
  await expect(page.getByText('Next task', { exact: true })).toBeVisible();
  await composer.fill('Line one');
  await composer.press('Shift+Enter');
  await expect(composer).toHaveValue('Line one\n');
  await composer.press('Enter');
  await expect(page.getByText('Line one', { exact: true })).toBeVisible();
  expect(run.calls.filter(c => c.path.endsWith('/correct'))).toHaveLength(1);
  expect(run.calls.filter(c => c.path.includes('/queue') && c.method === 'POST')).toHaveLength(2);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
});

test('correction distinguishes routing from application @S-365.1', async ({ page }) => {
  const run = await fixture(page);
  await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Message the agent...').fill('Use the smaller scope');
  await page.getByRole('button', { name: 'Send correction', exact: true }).click();
  await expect(page.getByText('Correction routed', { exact: true })).toBeVisible();
  expect(run.calls.filter(c => c.path.endsWith('/correct'))).toHaveLength(1);
  run.emit({ type: 'correction:ack', timestamp: 2, payload: {
    correctionId: 'corr-1', sessionId, runId, routedTo: ['orchestrator'], reason: 'Applied', applied: true,
  } });
  await expect(page.getByText('Correction applied', { exact: true })).toBeVisible();
});

test('pending messages can be edited and deleted before dispatch @S-365.2', async ({ page }) => {
  const run = await fixture(page);
  await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Message the agent...').fill('Second message');
  await page.getByRole('button', { name: 'More message actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Queue message', exact: true }).click();
  await expect(page.getByText('Second message', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit pending message' }).click();
  await page.getByRole('textbox', { name: 'Edit pending message' }).fill('Edited message');
  await page.getByRole('button', { name: 'Save pending message' }).click();
  await expect(page.getByText('Edited message', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Delete pending message' }).click();
  await expect(page.getByText('Edited message', { exact: true })).toHaveCount(0);
  expect(run.calls.some(c => c.method === 'DELETE')).toBe(true);
});

test('stop shows in-flight settlement @S-365.3', async ({ page }) => {
  const run = await fixture(page);
  await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByText('Stopping after current work settles', { exact: true })).toBeVisible();
  expect(run.calls.filter(c => c.path.endsWith('/stop'))).toHaveLength(1);
  run.emit({ type: 'run:completed', timestamp: 2, payload: { runId, success: false, stopped: true, seq: 4, summary: 'Stopped', durationMs: 1 } });
  await expect(page.getByText('Run stopped', { exact: true })).toBeVisible();
});

test('restart shows interrupted history without replay @S-365.5', async ({ page }) => {
  const run = await fixture(page);
  await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
  run.interrupt();
  await page.reload();
  await expect(page.getByText('Inspect fixture', { exact: true })).toBeVisible();
  await expect(page.getByText('Run interrupted', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  expect(run.calls.filter(c => c.path.endsWith('/run'))).toHaveLength(0);
});

test('queued message dispatch follows completion once @S-365.2', async ({ page }) => {
  const run = await fixture(page);
  await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Message the agent...').fill('Next task');
  await page.getByRole('button', { name: 'More message actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Queue message', exact: true }).click();
  await expect(page.getByText('Next task', { exact: true })).toHaveCount(1);
  run.emit({ type: 'run:completed', timestamp: 2, payload: { runId, success: true, seq: 4, summary: 'Done', durationMs: 1 } });
  run.emit({ type: 'session:queue', timestamp: 3, payload: { sessionId, queueRevision: 2, pendingMessages: [] } });
  run.emit({ type: 'session:run', timestamp: 4, payload: {
    sessionId, runId: 'next-run', runStatus: 'running',
    userTurn: { ...user, id: 'user-2', sequence: 3, metadata: { agentId: 'user', clientId: 'next' },
      steps: [{ ...user.steps[0]!, id: 'text-3', content: 'Next task' }] },
  } });
  await expect(page.getByText('Next task', { exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  expect(run.calls.filter(c => c.path.endsWith('/run/next-run/stop'))).toHaveLength(1);
  expect(run.calls.filter(c => c.path.endsWith('/run'))).toHaveLength(0);
});
