import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

async function controls(page: Page, pendingOnReopen = false) {
  let socket: WebSocketRoute | undefined;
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
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => {
    socket = ws;
    const sessionId = new URL(ws.url()).pathname.split('/').pop() ?? 'workspace-chat';
    const now = '2026-12-15T10:00:00Z';
    const activeTurns = pendingOnReopen && sessionId === 'workspace-chat' ? [{
      id: 'assistant', type: 'assistant', sequence: 1, startedAt: now, completedAt: null,
      status: 'streaming', metadata: { agentId: 'orchestrator', runId: 'run', toolConfirmations: [{
        id: 'request', version: 1, rememberable: true, toolName: 'shell_exec',
        command: 'git status --short', cwd: '.', prompt: 'Allow a shell command? Review the command in the agent chat.',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      }] }, steps: [],
    }] : [];
    ws.send(JSON.stringify({
      type: 'conversation:snapshot', timestamp: 1, payload: { sessionId, completedTurns: [],
        activeTurns, ...(activeTurns.length ? { activeRunId: 'run', runStatus: 'running' } : {}),
        pendingMessages: [], queueRevision: 0, totalTurns: activeTurns.length, seq: 0, timestamp: now },
    }));
  });
  await openInstalledStudio(page, '/p/agent?session=workspace-chat');
  return { calls, emit: async (event: unknown) => {
    await expect.poll(() => Boolean(socket)).toBe(true);
    socket!.send(JSON.stringify(event));
  } };
}

test('workspace and tool access are explicit before sending @S-367.3 @S-369.1', async ({ page }) => {
  await controls(page);
  await page.getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Workspace' }).getByRole('radio', { name: 'Isolated worktree', exact: true })).toBeChecked();
  await expect(page.getByText('Changes will be made in an isolated worktree.')).toBeVisible();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Ask', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByRole('radio', { name: 'Ask', exact: true })).toBeChecked();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Auto', { exact: true })).toBeVisible();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Full access', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByRole('radio', { name: 'Full access', exact: true })).toBeChecked();
  await expect(page.getByText('Hard restrictions still apply.')).toBeVisible();
});

test('run requests omit local workspace and send explicit worktree policy @S-367.3 @S-367.7 @S-369.1', async ({ page }) => {
  const fixture = await controls(page);
  await page.getByRole('button', { name: 'New chat' }).click();
  await expect(page.getByRole('heading', { name: 'What are we working on?' })).toBeVisible();
  await expect(page).not.toHaveURL(/session=/);
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Check request');
  await composer.press('Enter');
  await expect.poll(() => fixture.calls.filter(c => c.path.endsWith('/run')).length).toBe(1);
  const first = fixture.calls.find(c => c.path.endsWith('/run'))!.body as Record<string, unknown>;
  expect(first.sessionId).toBeUndefined();
  expect(first.workspace).toBeUndefined();
  expect(first.toolPolicy).toEqual({ mode: 'ask' });
  await expect(composer).toHaveValue('Check request');
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Workspace' }).getByRole('radio', { name: 'Isolated worktree', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await expect(composer).toHaveValue('Check request');
  await composer.press('Enter');
  await expect.poll(() => fixture.calls.filter(c => c.path.endsWith('/run')).length).toBe(2);
  const second = fixture.calls.filter(c => c.path.endsWith('/run'))[1]!.body as Record<string, unknown>;
  expect(second.workspace).toEqual({ mode: 'worktree' });
  await expect(composer).toHaveValue('Check request');
});

test('workspace and access reset when switching chats @S-367.3 @S-369.1', async ({ page }) => {
  await controls(page);
  await page.getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('radiogroup', { name: 'Workspace' }).getByText('Isolated worktree', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Workspace' }).getByRole('radio', { name: 'Isolated worktree', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Full access', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Tool access' }).getByRole('radio', { name: 'Full access', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('button', { name: 'Other chat', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Workspace settings' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Tool access' }).click();
  await expect(page.getByRole('radio', { name: 'Ask', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('button', { name: 'Workspace settings' }).click();
  await expect(page.getByRole('radio', { name: 'Current branch' })).toBeChecked();
});

test('Auto sends a separate tool policy for shell and scoped edits @S-369.6', async ({ page }) => {
  const fixture = await controls(page);
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('radiogroup', { name: 'Tool access' }).getByText('Auto', { exact: true }).click();
  const composer = page.getByPlaceholder('Message the agent...');
  await composer.fill('Read value.txt, edit it, run git status, then remove value.txt');
  await composer.press('Enter');
  await expect.poll(() => fixture.calls.find(c => c.path.endsWith('/run'))?.body)
    .toMatchObject({ toolPolicy: { mode: 'auto' } });
});

test('Ask displays the operation and answers each request once @S-369.5 @S-369.7', async ({ page }) => {
  const answers: unknown[] = [];
  await page.route('**/activity/activity.interaction.answer', async route => {
    answers.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, data: { id: 'receipt' } } });
  });
  const fixture = await controls(page);
  await expect(page.getByRole('button', { name: 'Tool access' })).toBeVisible();
  for (const [index, label] of ['Deny', 'Allow once', 'Allow for project'].entries()) {
    const id = 'request-' + index;
    const now = new Date().toISOString();
    const request = { id, version: 1, rememberable: true, toolName: 'shell_exec', command: 'git status --short', cwd: '.', prompt: 'Allow a shell command? Review the command in the agent chat.', expiresAt: new Date(Date.now() + 60000).toISOString() };
    await fixture.emit({ type: 'conversation:snapshot', timestamp: index + 2, payload: {
      sessionId: 'workspace-chat', completedTurns: [], activeRunId: 'run', runStatus: 'running',
      activeTurns: [{ id: 'assistant', type: 'assistant', sequence: 1, startedAt: now, completedAt: null,
        status: 'streaming', metadata: { agentId: 'orchestrator', runId: 'run', toolConfirmations: [request] }, steps: [] }],
      pendingMessages: [], queueRevision: 0, totalTurns: 1, seq: index + 2, timestamp: now,
    } });
    await expect(page.getByText(/git status --short/)).toBeVisible();
    const remember = page.getByRole('checkbox', { name: 'Remember for this project' });
    await expect(remember).not.toBeChecked();
    if (index !== 1) await remember.check();
    await page.getByRole('button', { name: label, exact: true }).click();
    await expect(page.getByRole('region', { name: 'Tool approval' })).toHaveCount(0);
    await expect.poll(() => answers.length).toBe(index + 1);
    expect(answers[index]).toMatchObject({ id, expectedVersion: 1, answer: ['decline', 'approve', 'approve_project'][index], requestKey: expect.any(String) });
  }
});

test('project command permissions can be added, reviewed and revoked @S-369.8 @S-369.9', async ({ page }) => {
  await controls(page);
  let approvals: { id: string; command: string; cwd: string }[] = [];
  await page.route('**/settings/tool-approvals**', async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      const input = req.postDataJSON();
      if (input.command !== 'git status' || input.cwd !== 'tools') {
        return route.fulfill({ status: 400, json: { ok: false, error: { message: 'Unsupported command' } } });
      }
      approvals = [{ id: 'rule', ...input }];
      return route.fulfill({ json: { approval: approvals[0] } });
    }
    if (req.method() === 'DELETE' && req.url().endsWith('/rule')) {
      approvals = [];
      return route.fulfill({ json: { removed: true } });
    }
    return route.fulfill({ json: { approvals } });
  });
  await page.getByRole('button', { name: 'Tool access' }).click();
  await page.getByRole('button', { name: 'Manage command permissions' }).click();
  await expect(page.getByRole('tab', { name: 'Command permissions' })).toHaveAttribute('aria-selected', 'true');
  const command = page.getByRole('textbox', { name: 'Exact command' });
  await command.fill('git *');
  await page.getByRole('button', { name: 'Add permission' }).click();
  await expect(page.getByText('Unsupported command')).toBeVisible();
  await command.fill('git status');
  await page.getByRole('textbox', { name: 'Working directory' }).fill('tools');
  await page.getByRole('button', { name: 'Add permission' }).click();
  await expect(page.getByText('git status', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('git status', { exact: true })).toBeVisible();
  await expect(page.getByText('tools', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Revoke git status in tools' }).click();
  await expect(page.getByText('No saved commands')).toBeVisible();
  expect(approvals).toHaveLength(0);
});

for (const theme of ['light', 'dark'] as const) {
  test(`command approval is integrated with the composer in ${theme} @S-369.13`, async ({ page }) => {
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme);
    if (theme === 'dark') await page.setViewportSize({ width: 820, height: 650 });
    const fixture = await controls(page);
    const now = new Date().toISOString();
    await fixture.emit({ type: 'conversation:snapshot', timestamp: 2, payload: {
      sessionId: 'workspace-chat', completedTurns: [], activeRunId: 'run', runStatus: 'running',
      activeTurns: [{ id: 'assistant', type: 'assistant', sequence: 1, startedAt: now, completedAt: null,
        status: 'streaming', metadata: { agentId: 'orchestrator', runId: 'run', toolConfirmations: [{
          id: 'request', version: 1, rememberable: true, toolName: 'shell_exec',
          command: 'git status --short', cwd: 'packages/app', prompt: 'Legacy prompt',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        }] }, steps: [] }],
      pendingMessages: [], queueRevision: 0, totalTurns: 1, seq: 2, timestamp: now,
    } });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const panel = page.getByRole('region', { name: 'Tool approval' });
    await expect(panel.getByText('Allow this command?', { exact: true })).toBeVisible();
    await expect(panel.locator('code').filter({ hasText: 'git status --short' })).toHaveText('git status --short');
    await expect(panel.getByText('packages/app', { exact: true })).toBeVisible();
    await expect(panel.getByRole('status')).toContainText('Waiting for approval');
    await expect(page.getByText('Running command…', { exact: true })).toHaveCount(0);
    await expect(panel.getByRole('checkbox', { name: 'Remember for this project' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Allow once' })).toBeVisible();
  });
}

test('pending approval is restored from the chat snapshot after navigation and reload @S-369.13', async ({ page }) => {
  await controls(page, true);
  const panel = page.getByRole('region', { name: 'Tool approval' });
  await expect(panel.getByText('Allow this command?', { exact: true })).toBeVisible();
  await expect(panel.getByText('Working directory')).toHaveCount(0);
  await page.goto(new URL('/p/agent?session=other-chat', page.url()).href);
  await expect(panel).toHaveCount(0);
  await page.goto(new URL('/p/agent?session=workspace-chat', page.url()).href);
  await expect(panel.locator('code')).toHaveText('git status --short');
  await page.reload();
  await expect(panel.getByRole('button', { name: 'Allow once' })).toBeVisible();
  await expect(panel.getByRole('checkbox', { name: 'Remember for this project' })).not.toBeChecked();
});

test('Auto approval shows uncertain risk without a project grant @S-369.13', async ({ page }) => {
  const fixture = await controls(page);
  const now = new Date().toISOString();
  await fixture.emit({ type: 'conversation:snapshot', timestamp: 2, payload: {
    sessionId: 'workspace-chat', completedTurns: [], activeRunId: 'run', runStatus: 'running',
    activeTurns: [{ id: 'assistant', type: 'assistant', sequence: 1, startedAt: now, completedAt: null,
      status: 'streaming', metadata: { agentId: 'orchestrator', runId: 'run', toolConfirmations: [{
        id: 'auto-request', version: 1, toolName: 'shell_exec', command: 'echo approval-check', risk: 'uncertain',
        prompt: 'Allow a shell command? Review the command in the agent chat.', expiresAt: new Date(Date.now() + 60000).toISOString(),
      }] }, steps: [] }],
    pendingMessages: [], queueRevision: 0, totalTurns: 1, seq: 2, timestamp: now,
  } });
  const panel = page.getByRole('region', { name: 'Tool approval' });
  await expect(panel.locator('code')).toHaveText('echo approval-check');
  await expect(panel.getByRole('status')).toContainText('uncertain risk');
  await expect(panel.getByRole('checkbox', { name: 'Remember for this project' })).toHaveCount(0);
});

test('approval hides immediately and restores on failure for retry @S-369.15', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  await page.route('**/activity/activity.interaction.answer', async route => {
    count++;
    if (count === 1) {
      await gate;
      return route.fulfill({ status: 500, json: { ok: false, error: { message: 'private server detail' } } });
    }
    return route.fulfill({ json: { ok: true, data: { id: 'receipt' } } });
  });
  const fixture = await controls(page);
  const now = new Date().toISOString();
  await fixture.emit({ type: 'conversation:snapshot', timestamp: 2, payload: {
    sessionId: 'workspace-chat', completedTurns: [], activeRunId: 'run', runStatus: 'running',
    activeTurns: [{ id: 'assistant', type: 'assistant', sequence: 1, startedAt: now, completedAt: null,
      status: 'streaming', metadata: { agentId: 'orchestrator', runId: 'run', toolConfirmations: [
        { id: 'first', version: 1, rememberable: true, command: 'git status', prompt: 'First', expiresAt: new Date(Date.now() + 60000).toISOString() },
        { id: 'second', version: 1, command: 'pwd', prompt: 'Second', expiresAt: new Date(Date.now() + 60000).toISOString() },
      ] }, steps: [] }],
    pendingMessages: [], queueRevision: 0, totalTurns: 1, seq: 2, timestamp: now,
  } });
  const panel = page.getByRole('region', { name: 'Tool approval' });
  await panel.getByRole('checkbox', { name: 'Remember for this project' }).check();
  await panel.getByRole('button', { name: 'Allow for project' }).click();
  await expect(panel.getByText('git status', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('pwd', { exact: true })).toBeVisible();
  release();
  await expect(panel.getByText('git status', { exact: true })).toBeVisible();
  await expect(panel.getByRole('alert').filter({ hasText: /try again/i })).toBeVisible();
  await expect(panel.getByText('private server detail')).toHaveCount(0);
  await expect(panel.getByRole('checkbox', { name: 'Remember for this project' })).toBeChecked();
  await panel.getByRole('button', { name: 'Allow for project' }).click();
  await expect(panel.getByText('git status', { exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Deny' }).click();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => count).toBe(3);
});
