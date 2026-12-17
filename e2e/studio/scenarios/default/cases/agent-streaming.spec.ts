import { test, expect, type WebSocketRoute } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

const now = '2026-12-15T10:00:00Z';
const assistant = {
  id: 'assistant-a', type: 'assistant', sequence: 2, startedAt: now, completedAt: null,
  status: 'streaming', metadata: { agentId: 'orchestrator' }, steps: [],
};
const text = (content: string) => ({ id: 'text-a', type: 'text', timestamp: now, role: 'assistant', content });
const tool = { id: 'tool-a', type: 'tool_use', timestamp: now, toolName: 'fs:read', input: { path: 'src/example.ts' }, status: 'pending' };

test('a rejected report does not mask the corrected answer @S-364.23', async ({ page }) => {
  let socket: WebSocketRoute | undefined;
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
  const rejected = { ...tool, id: 'report-1', toolName: 'report', input: { answer: 'Rejected answer' }, status: 'done', success: false };
  delta({ kind: 'turn:created', seq: 1, turn: assistant });
  delta({ kind: 'turn:step:appended', seq: 2, turnId: 'assistant-a', step: text('Rejected answer') });
  delta({ kind: 'turn:step:appended', seq: 3, turnId: 'assistant-a', step: rejected });
  delta({ kind: 'turn:step:appended', seq: 4, turnId: 'assistant-a', step: { ...text('Corrected **answer**'), id: 'text-b' } });
  await expect(page.getByText('Corrected answer')).toBeVisible();
  await expect(page.getByText('Rejected answer')).toHaveCount(0);
  delta({ kind: 'turn:step:appended', seq: 5, turnId: 'assistant-a', step: {
    ...rejected, id: 'report-2', input: { answer: 'Corrected **answer**' }, success: true,
  } });
  delta({ kind: 'turn:status', seq: 6, turnId: 'assistant-a', status: 'completed', completedAt: now });
  await expect(page.getByText('Corrected answer')).toHaveCount(1);
  await expect(page.getByText('Rejected answer')).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy message' }).click();
});

test('a report corrected after a file read remains visible @S-364.24', async ({ page }) => {
  let socket: WebSocketRoute | undefined;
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
  delta({ kind: 'turn:created', seq: 1, turn: assistant });
  delta({ kind: 'turn:step:appended', seq: 2, turnId: 'assistant-a', step: { ...tool, status: 'done' } });
  delta({ kind: 'turn:step:appended', seq: 3, turnId: 'assistant-a', step: text('Unsupported finding') });
  delta({ kind: 'turn:step:appended', seq: 4, turnId: 'assistant-a', step: {
    ...tool, id: 'report-1', toolName: 'report', input: { answer: 'Unsupported finding' }, status: 'done', success: false,
  } });
  delta({ kind: 'turn:step:appended', seq: 5, turnId: 'assistant-a', step: { ...text('Finding from the file'), id: 'text-b' } });
  await expect(page.getByText('Finding from the file')).toBeVisible();
  await expect(page.getByText('Unsupported finding')).toHaveCount(0);
  delta({ kind: 'turn:step:appended', seq: 6, turnId: 'assistant-a', step: {
    ...tool, id: 'report-2', toolName: 'report', input: { answer: 'Finding from the file' }, status: 'done', success: true,
  } });
  delta({ kind: 'turn:status', seq: 7, turnId: 'assistant-a', status: 'completed', completedAt: now });
  await expect(page.getByText('Finding from the file')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Copy message' })).toBeVisible();
});

test('working feedback remains between tool and text updates @S-364.22', async ({ page }) => {
  let socket: WebSocketRoute | undefined;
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
  socket!.send(JSON.stringify({ type: 'session:run', timestamp: 1, payload: { sessionId: 'chat-a', runId: 'run-a',
    userTurn: { id: 'user-a', type: 'user', sequence: 1, startedAt: now, completedAt: now, status: 'completed',
      metadata: { agentId: 'user', clientId: 'client-a' }, steps: [{ ...text('Check progress'), role: 'user' }] } } }));
  delta({ kind: 'turn:created', seq: 1, turn: assistant });
  await expect(page.getByText('Thinking…', { exact: true })).toBeVisible();
  delta({ kind: 'turn:step:appended', seq: 2, turnId: 'assistant-a', step: text('**Reading** the project.') });
  await expect(page.getByText('Reading the project.')).toBeVisible();
  delta({ kind: 'turn:step:appended', seq: 3, turnId: 'assistant-a', step: tool });
  await expect(page.getByRole('button', { name: /1 action/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /1 action/ })).toHaveText('1 action');
  await expect(page.getByText('Reading example.ts', { exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Thinking…' })).toHaveCount(0);
  delta({ kind: 'turn:step:updated', seq: 4, turnId: 'assistant-a', step: { ...tool, status: 'done' } });
  await expect(page.getByText('Read example.ts · Continuing…', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /1 action/ })).toBeVisible();
  await expect(page.getByText(/· (?:\d+s|\d+m \d{2}s)/)).toBeVisible({ timeout: 6000 });
  const report = { ...tool, id: 'report-check', toolName: 'report', input: { answer: 'Reading the project.' }, status: 'pending' };
  delta({ kind: 'turn:step:appended', seq: 5, turnId: 'assistant-a', step: report });
  await expect(page.getByText('Read example.ts · Continuing…', { exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Checking answer…' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /1 action/ })).toHaveCount(1);
  delta({ kind: 'turn:step:updated', seq: 6, turnId: 'assistant-a', step: { ...report, status: 'done', success: true } });
  await expect(page.getByRole('status').filter({ hasText: 'Checking answer…' })).toHaveCount(0);
  delta({ kind: 'turn:status', seq: 7, turnId: 'assistant-a', status: 'completed', completedAt: now });
  await expect(page.getByText('Continuing…', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Working' })).toHaveCount(0);
});

test('response streams before completion and survives chat switching @S-364.18 @S-364.19 @S-364.25', async ({ page }) => {
  let releaseStart!: () => void;
  const startGate = new Promise<void>(resolve => { releaseStart = resolve; });
  let socket: WebSocketRoute | undefined;
  let completed = false;
  let userTurn: Record<string, unknown> | undefined;
  await page.route(/\/plugins\/agents\//, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [
      { id: 'chat-a', name: 'First chat', agentId: 'orchestrator', runCount: 1 },
      { id: 'chat-b', name: 'Second chat', agentId: 'orchestrator', runCount: 0 },
    ], total: 2 } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    if (path.endsWith('/run') && req.method() === 'POST') {
      const body = req.postDataJSON() as { clientId: string; task: string };
      userTurn = { id: 'user-a', type: 'user', sequence: 1, startedAt: now, completedAt: now, status: 'completed',
        metadata: { agentId: 'user', clientId: body.clientId }, steps: [{ ...text(body.task), role: 'user' }] };
      await startGate;
      return route.fulfill({ json: { sessionId: 'chat-a', runId: 'run-a', userTurn } });
    }
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => {
    const sessionId = new URL(ws.url()).pathname.split('/').pop();
    if (sessionId === 'chat-a') { socket = ws; }
    ws.send(JSON.stringify({ type: 'conversation:snapshot', timestamp: 1, payload: {
      sessionId, completedTurns: completed && sessionId === 'chat-a' ? [userTurn, {
        ...assistant, status: 'completed', completedAt: now, steps: [text('First streamed fragment. Final streamed text.'), { ...tool, status: 'done' }],
      }] : [], activeTurns: [], pendingMessages: [], queueRevision: 0, totalTurns: completed ? 2 : 0,
      seq: completed && sessionId === 'chat-a' ? 7 : 0, timestamp: now,
    } }));
  });
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Review streaming');
  await composer.press('Enter');
  await expect(page.getByText('Review streaming', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Thinking…', { exact: true })).toBeVisible();
  releaseStart();
  await expect.poll(() => !!socket && !!userTurn).toBe(true);
  await expect(page.getByText('Review streaming', { exact: true })).toHaveCount(1);
  const delta = (value: unknown) => socket!.send(JSON.stringify({ type: 'turn:delta', timestamp: 1, payload: { sessionId: 'chat-a', delta: value } }));
  delta({ kind: 'turn:created', seq: 1, turn: assistant });
  delta({ kind: 'turn:step:appended', seq: 2, turnId: 'assistant-a', step: text('First streamed fragment.') });
  await expect(page.getByText('First streamed fragment.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(1);
  delta({ kind: 'turn:step:appended', seq: 3, turnId: 'assistant-a', step: tool });
  await expect(page.getByRole('button', { name: /1 action/ })).toBeVisible();
  delta({ kind: 'turn:step:updated', seq: 4, turnId: 'assistant-a', step: text('First streamed fragment. Final streamed text.') });
  await expect(page.getByText('First streamed fragment. Final streamed text.')).toBeVisible();
  delta({ kind: 'turn:step:updated', seq: 5, turnId: 'assistant-a', step: { ...tool, status: 'done' } });
  delta({ kind: 'turn:metadata', seq: 6, turnId: 'assistant-a', patch: { runId: 'run-a' } });
  completed = true;
  delta({ kind: 'turn:status', seq: 7, turnId: 'assistant-a', status: 'completed', completedAt: now });
  await expect(page.getByRole('button', { name: 'Copy message' })).toHaveCount(2);
  await expect(page.getByText('First streamed fragment. Final streamed text.')).toHaveCount(1);
  await page.getByRole('button', { name: 'Second chat', exact: true }).click();
  await expect(page.getByText('First streamed fragment. Final streamed text.')).toHaveCount(0);
  await page.getByRole('button', { name: 'First chat', exact: true }).click();
  await expect(page.getByText('First streamed fragment. Final streamed text.')).toHaveCount(1);
});

test('failed start restores the draft @S-364.18', async ({ page }) => {
  await page.route(/\/plugins\/agents\//, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat', agentId: 'orchestrator' }], total: 1 } });
    if (path.endsWith('/run')) return route.fulfill({ status: 503, json: { ok: false, error: { message: 'Agent unavailable' } } });
    return route.fulfill({ json: {} });
  });
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Keep failed draft');
  await composer.press('Enter');
  await expect(composer).toHaveValue('Keep failed draft');
  await expect(page.getByText(/Agent unavailable/)).toBeVisible();
});

test('first response streams in a new chat before its first snapshot @S-364.21', async ({ page }) => {
  let releaseStart!: () => void;
  const startGate = new Promise<void>(resolve => { releaseStart = resolve; });
  let socket: WebSocketRoute | undefined;
  let userTurn: Record<string, unknown> | undefined;
  await page.route(/\/plugins\/agents\//, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [], total: 0 } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    if (path.endsWith('/run') && req.method() === 'POST') {
      const body = req.postDataJSON() as { clientId: string; task: string };
      userTurn = { id: 'user-new', type: 'user', sequence: 1, startedAt: now, completedAt: now, status: 'completed',
        metadata: { agentId: 'user', clientId: body.clientId }, steps: [{ ...text(body.task), role: 'user' }] };
      await startGate;
      return route.fulfill({ json: { sessionId: 'chat-new', runId: 'run-new', userTurn } });
    }
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => { socket = ws; });
  await openInstalledStudio(page, '/p/agent');
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Start a new conversation');
  await composer.press('Enter');
  await expect(page.getByText('Start a new conversation', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Thinking…', { exact: true })).toBeVisible();
  releaseStart();
  await expect.poll(() => !!socket && !!userTurn).toBe(true);
  const delta = (value: unknown) => socket!.send(JSON.stringify({ type: 'turn:delta', timestamp: 1, payload: { sessionId: 'chat-new', delta: value } }));
  delta({ kind: 'turn:created', seq: 1, turn: assistant });
  const first = 'A'.repeat(550);
  delta({ kind: 'turn:step:appended', seq: 1, turnId: 'assistant-a', step: text(first) });
  await expect(page.getByText(first, { exact: true })).toBeVisible();
  delta({ kind: 'turn:step:updated', seq: 7, turnId: 'assistant-a', step: text(first + ' final fragment') });
  await expect(page.getByText(first + ' final fragment', { exact: true })).toBeVisible();
  socket!.send(JSON.stringify({ type: 'conversation:snapshot', timestamp: 1, payload: {
    sessionId: 'chat-new', completedTurns: [userTurn], activeTurns: [{ ...assistant, steps: [text(first)] }],
    activeRunId: 'run-new', runStatus: 'running', pendingMessages: [], queueRevision: 0, totalTurns: 2, seq: 1, timestamp: now,
  } }));
  await expect(page.getByText(first + ' final fragment', { exact: true })).toBeVisible();
  delta({ kind: 'turn:status', seq: 8, turnId: 'assistant-a', status: 'completed', completedAt: now });
  await expect(page.getByText(first + ' final fragment', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Start a new conversation', { exact: true })).toHaveCount(1);
});

test('a progress update leaves the final report visible @S-364.27 @S-364.32', async ({ page }) => {
  let socket: WebSocketRoute | undefined;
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
  delta({ kind: 'turn:created', seq: 1, turn: assistant });
  delta({ kind: 'turn:step:appended', seq: 2, turnId: 'assistant-a', step: { ...text('The cache configuration points to the local store. I will check its initialization next.'), purpose: 'progress' } });
  await expect(page.getByText('The cache configuration points to the local store.', { exact: false })).toBeVisible();
  delta({ kind: 'turn:step:appended', seq: 3, turnId: 'assistant-a', step: { ...tool, status: 'done' } });
  delta({ kind: 'turn:step:appended', seq: 4, turnId: 'assistant-a', step: {
    ...tool, id: 'report-final', toolName: 'report', input: { answer: 'The local store initializes correctly.' }, status: 'done', success: true,
  } });
  delta({ kind: 'turn:status', seq: 5, turnId: 'assistant-a', status: 'completed', completedAt: now });
  await expect(page.getByText('The local store initializes correctly.', { exact: true })).toHaveCount(1);
});

for (const theme of ['light', 'dark']) {
  test(`tool refusals stay readable and missing counters stay hidden in ${theme} @S-364.31`, async ({ page }) => {
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme);
    if (theme === 'dark') await page.setViewportSize({ width: 820, height: 650 });
    await page.route(/\/plugins\/agents\//, route => route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat', agentId: 'orchestrator' }], turns: [] } }));
    const refusal = 'Tool policy: Confirmation declined';
    const done = { ...tool, status: 'done', success: true, metadata: { resultCount: null, exitCode: null } };
    const turn = { ...assistant, status: 'completed', completedAt: now, steps: [
      { ...done, toolName: 'fs_read', output: 'read' },
      { ...done, id: 'list', toolName: 'fs_list', metadata: { resultCount: 0 }, output: 'empty' },
      { ...done, id: 'denied', toolName: 'shell_exec', input: { command: 'git status' }, success: false, output: refusal },
    ] };
    await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => ws.send(JSON.stringify({
      type: 'conversation:snapshot', timestamp: 1, payload: { sessionId: 'chat-a', completedTurns: [turn],
        activeTurns: [], pendingMessages: [], queueRevision: 0, totalTurns: 1, seq: 1, timestamp: now },
    })));
    await openInstalledStudio(page, '/p/agent?session=chat-a');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const group = page.getByRole('button', { name: /3 actions/ });
    if (await group.getAttribute('aria-expanded') === 'false') await group.click();
    await expect(page.getByText(/^(exit|results)$/)).toHaveCount(0);
    await expect(page.getByText('0 results', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /Bash/ }).click();
    const contrast = await page.locator('pre').filter({ hasText: refusal }).evaluate(element => {
      const style = getComputedStyle(element);
      const luminance = (color: string) => (color.match(/\d+/g) ?? []).slice(0, 3).reduce((sum, value, i) => {
        const c = Number(value) / 255;
        return sum + [0.2126, 0.7152, 0.0722][i]! * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      }, 0);
      const a = luminance(style.color), b = luminance(style.backgroundColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  });
}

test('Bash failures explain the command even in an older transcript @S-364.34', async ({ page }) => {
  const legacy = 'NON_ZERO_EXIT: Command failed with exit code 1\nNext step: Inspect stderr/stdout below. Pipe output through grep/head/tail to narrow it down.';
  const failed = { ...tool, toolName: 'shell_exec', status: 'done', success: false, input: { command: 'check-run' }, output: legacy };
  const turn = { ...assistant, status: 'completed', completedAt: now, steps: [
    { ...failed, id: 'report', metadata: { exitCode: 1, stderr: 'warning: deprecated option\nHTTP 404: run not found\nAuthorization: Bearer hidden-value', stdout: 'Checking run 12' } },
    { ...failed, id: 'build', metadata: { exitCode: 2, stdout: 'Building…\nerror TS1234: missing type' } },
    { ...failed, id: 'empty', metadata: { exitCode: 1 } },
  ] };
  await page.route(/\/plugins\/agents\//, route => route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat', agentId: 'orchestrator' }], turns: [turn] } }));
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => ws.send(JSON.stringify({
    type: 'conversation:snapshot', timestamp: 1, payload: { sessionId: 'chat-a', completedTurns: [turn],
      activeTurns: [], pendingMessages: [], queueRevision: 0, totalTurns: 1, seq: 1, timestamp: now },
  })));
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  await page.reload();
  await page.getByRole('button', { name: /3 actions/ }).click();
  await expect(page.getByText('HTTP 404: run not found', { exact: true })).toBeVisible();
  await expect(page.getByText('error TS1234: missing type', { exact: true })).toBeVisible();
  await expect(page.getByText('No diagnostic output.', { exact: true })).toBeVisible();
  await expect(page.getByText('exit 2', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Bash/ }).first().click();
  await expect(page.locator('pre').filter({ hasText: 'Checking run 12' })).toContainText('warning: deprecated option');
  await expect(page.getByText(/HTTP 404: run not found/)).toHaveCount(1);
  await expect(page.getByText(/hidden-value|NON_ZERO_EXIT|grep\/head\/tail/)).toHaveCount(0);
});

test('a long Unicode answer survives reconnect once per turn @S-364.38', async ({ page }) => {
  const answer = 'Проверка 🌙\n\n`workflow`\n\n' + 'данные '.repeat(6000) + 'конец ответа';
  await page.route(/\/plugins\/agents\//, route => route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat', agentId: 'orchestrator' }], turns: [] } }));
  const turn = { ...assistant, status: 'completed', completedAt: now, steps: [
    text(answer), { ...tool, toolName: 'report', input: { answer }, status: 'done', success: true },
  ] };
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => ws.send(JSON.stringify({
    type: 'conversation:snapshot', timestamp: 1, payload: { sessionId: 'chat-a', completedTurns: [turn],
      activeTurns: [], pendingMessages: [], queueRevision: 0, totalTurns: 1, seq: 1, timestamp: now },
  })));
  await openInstalledStudio(page, '/p/agent?session=chat-a');
  await expect(page.getByText('Проверка 🌙')).toHaveCount(1);
  await page.reload();
  await expect(page.getByText(/конец ответа/)).toHaveCount(1);
  await expect(page.getByText('Проверка 🌙')).toHaveCount(1);
});

for (const theme of ['light', 'dark']) {
  test(`MCP activity separates results from technical details in ${theme} @S-364.39`, async ({ page }) => {
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme);
    if (theme === 'dark') await page.setViewportSize({ width: 670, height: 720 });
    await page.route(/\/plugins\/agents\//, route => route.fulfill({ json: { sessions: [{ id: 'chat-a', name: 'First chat', agentId: 'orchestrator' }], turns: [] } }));
    const name = 'workflow__workflow_runs_list';
    const done = { ...tool, status: 'done', success: true };
    const turn = { ...assistant, status: 'completed', completedAt: now, steps: [
      { ...done, toolName: 'mcp_kb_labs_cc1aeee3_search', metadata: { mcpServerId: 'kb-labs', mcpOperation: 'search' }, input: { query: name },
        output: JSON.stringify({ tools: [{ name, description: 'List workflow runs', inputSchema: { type: 'object' } }], totalMatches: 1 }) },
      { ...done, id: 'call', toolName: 'mcp_kb_labs_cc1aeee3_call', metadata: { mcpServerId: 'kb-labs', mcpOperation: 'call' }, input: { name, arguments: { limit: 4 } },
        output: JSON.stringify({ ok: true, data: { runs: [{ name: 'scheduled-report', status: 'failed' }], total: 1 } }) },
      { ...done, id: 'direct', toolName: 'files__files_list', metadata: { mcpServerId: 'example', mcpOperation: 'direct' },
        input: {}, output: '[]' },
      { ...done, id: 'empty', toolName: 'mcp_example_search', metadata: { mcpServerId: 'example', mcpOperation: 'search' }, input: { query: 'unused' }, output: '{"tools":[],"totalMatches":0}' },
      { ...done, id: 'failed', toolName: 'mcp_example_call', metadata: { mcpServerId: 'example', mcpOperation: 'call' }, input: { name: 'docs__documents_list' }, success: false, output: 'Server unavailable' },
    ] };
    await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => ws.send(JSON.stringify({
      type: 'conversation:snapshot', timestamp: 1, payload: { sessionId: 'chat-a', completedTurns: [turn],
        activeTurns: [], pendingMessages: [], queueRevision: 0, totalTurns: 1, seq: 1, timestamp: now },
    })));
    await openInstalledStudio(page, '/p/agent?session=chat-a');
    const group = page.getByRole('button', { name: /5 actions/ });
    await expect(group).toContainText('KB Labs');
    await expect(group).not.toContainText(/cc1aeee3/i);
    await group.click();
    await expect(page.getByRole('button', { name: /Example.*List files|List files.*Example/ })).toBeVisible();
    await expect(page.getByText('Server unavailable')).toBeVisible();
    await page.getByRole('button', { name: /KB Labs.*Search|Search.*KB Labs/ }).click();
    await expect(page.getByText(/inputSchema/)).not.toBeVisible();
    await page.getByRole('button', { name: /KB Labs.*List workflow runs|List workflow runs.*KB Labs/ }).click();
    await expect(page.getByText('scheduled-report', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /Example.*Search|Search.*Example/ }).click();
    await expect(page.getByText(/No matching tools/)).toBeVisible();
    await page.getByText('Technical details', { exact: true }).first().click();
    await expect(page.getByText(/mcp_kb_labs_cc1aeee3_search/)).toBeVisible();
    await expect(page.getByText(/inputSchema/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
