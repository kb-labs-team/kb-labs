import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

for (const runner of ['native', 'codex']) {
  test('installed Ask waits for an operator before running Bash ' + (runner === 'native' ? '@S-369.12' : '@S-413.5'), async ({ page }) => {
    test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured tool-calling provider and a disposable chat');
    test.setTimeout(180_000);
    await openInstalledStudio(page, '/p/agent');
    await page.getByText('New chat', { exact: true }).first().click();
    await page.getByRole('button', { name: 'Tool access' }).click();
    await expect(page.getByRole('radio', { name: 'Read-only' })).toHaveCount(0);
    await expect(page.getByRole('radio', { name: 'Ask' })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Auto' })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Full access' })).toBeVisible();
    await page.getByRole('button', { name: 'Tool access' }).click();
    await expect(page.getByRole('button', { name: 'Tool access' })).toContainText('Ask');
    if (runner === 'codex') {
      test.skip(process.env.KB_TEST_CODEX_ASK !== '1', 'Requires local Codex App Server');
      await page.getByRole('button', { name: 'Model settings' }).click();
      await page.getByText('Codex', { exact: true }).last().click();
      await page.getByRole('button', { name: 'Model settings' }).click();
    }
    const composer = page.getByPlaceholder('Message the agent...').first();
    // Observe the operator's actual live channel. A later successful REST read
    // would hide a dropped confirmation or terminal event in a worker pool.
    const completions: { runId: string; turn?: { steps: {
      type: string; toolName?: string; input?: { command?: string }; success?: boolean; output?: unknown;
    }[] } }[] = [];
    page.on('websocket', socket => {
      if (!new URL(socket.url()).pathname.includes('/ws/plugins/agents/session/')) return;
      socket.on('framereceived', ({ payload }) => {
        const message = JSON.parse(payload.toString());
        if (message.type === 'run:completed') completions.push(message.payload);
      });
    });
    for (const answer of ['Deny', 'Allow once']) {
      const started = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname.endsWith('/plugins/agents/run'));
      await composer.fill('Call shell_exec exactly once with command "echo approval-check". Do not retry. Then report the result.');
      await composer.press('Enter');
      const run = await started;
      expect(run.request().postDataJSON().backendId ?? 'native').toBe(runner);
      const { data: { runId } } = await run.json();
      expect(runId).toBeTruthy();
      const panel = page.getByRole('region', { name: 'Tool approval' });
      await expect(panel.getByText('Allow this command?', { exact: true })).toBeVisible({ timeout: 30000 });
      await expect(panel.locator('code')).toHaveText('echo approval-check');
      await expect(panel.getByRole('status')).toHaveText('Waiting for approval');
      await expect(panel.getByText(answer, { exact: true })).toBeVisible();
      const submitted = page.waitForResponse(response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/activity/activity.interaction.answer'));
      await panel.getByRole('button', { name: answer, exact: true }).click();
      const response = await submitted;
      expect(response.request().postDataJSON()).toMatchObject({
        answer: answer === 'Deny' ? 'decline' : 'approve',
      });
      expect(response.ok(), 'Activity must accept the operator decision').toBeTruthy();
      expect(await response.json()).toMatchObject({ ok: true });
      await expect(panel).toBeHidden({ timeout: 10000 });
      const matching = () => completions.filter(item => item.runId === runId);
      await expect.poll(() => matching().length, { timeout: 45000 }).toBe(1);
      const steps = matching()[0]?.turn?.steps.filter(step => step.type === 'tool_use'
        && step.toolName === 'shell_exec' && step.input?.command === 'echo approval-check');
      expect(steps).toHaveLength(1);
      expect(steps?.[0]?.success).toBe(answer === 'Allow once');
      if (answer === 'Allow once') expect(steps?.[0]?.output).toContain('approval-check');
      await expect(page.getByRole('button', { name: 'Tool access' })).toBeEnabled({ timeout: 20000 });
    }
  });
}

test('nested script failures keep the actual shell diagnostic @S-364.40', async ({ page }) => {
  test.skip(process.env.KB_TEST_LIVE_AGENT !== '1' || process.env.KB_TEST_CLEAN_SCRIPT !== '1',
    'Requires a disposable project with freshly scaffolded build-check, no dependencies or global tsc');
  test.setTimeout(100_000);
  await openInstalledStudio(page, '/p/agent');
  await page.getByRole('button', { name: 'New chat' }).click();
  await expect(page.getByRole('button', { name: 'Tool access' })).toContainText('Ask');
  const composer = page.getByPlaceholder('Message the agent...').first();
  const cwd = '.kb/plugins/build-check';
  const diagnostics: string[] = [];
  page.on('websocket', socket => {
    if (!new URL(socket.url()).pathname.includes('/ws/plugins/agents/session/')) return;
    socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(payload.toString());
      if (message.type !== 'run:completed') return;
      for (const step of message.payload.turn?.steps ?? []) {
        if (step.type === 'tool_use' && step.toolName === 'shell_exec' && step.success === false) {
          diagnostics.push(String(step.output));
        }
      }
    });
  });
  await composer.fill('Call shell_exec once with command "npm run verify" and cwd "' + cwd +
    '". Report the actual diagnostic and exit code. Do not retry, install or edit anything.');
  await composer.press('Enter');
  const panel = page.getByRole('region', { name: 'Tool approval' });
  await expect(panel).toBeVisible({ timeout: 30000 });
  await expect(panel.locator('code').first()).toHaveText('npm run verify');
  await expect(panel).toContainText(cwd);
  await panel.getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect.poll(() => diagnostics.length, { timeout: 50000 }).toBe(1);
  expect(diagnostics[0]).toContain('exit 127');
  expect(diagnostics[0]).toMatch(/tsc: (command )?not found/);
  expect(diagnostics[0]).not.toContain('Command not found: npm run verify');
});

test('Ask session edits grant reuses across writes and resets cleanly @S-369.22', async ({ page }) => {
  test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured tool-calling provider and a disposable chat');
  test.setTimeout(180_000);
  await openInstalledStudio(page, '/p/agent');
  await page.getByRole('button', { name: 'New chat' }).click();
  const composer = page.getByPlaceholder('Message the agent...').first();
  const panel = page.getByRole('region', { name: 'Tool approval' });

  const completions: { runId: string; turn?: { id?: string; steps: {
    type: string; toolName?: string; input?: { path?: string }; success?: boolean;
  }[] } }[] = [];
  const turnToRun = new Map<string, string>();
  const confirmationTurnIds: string[] = [];
  page.on('websocket', socket => {
    if (!new URL(socket.url()).pathname.includes('/ws/plugins/agents/session/')) return;
    socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(payload.toString());
      if (message.type === 'run:completed') {
        const payload = message.payload;
        completions.push(payload);
        if (payload?.turn?.id && payload?.runId) {
          turnToRun.set(String(payload.turn.id), String(payload.runId));
        }
      }
      if (message.type === 'turn:delta') {
        const delta = message.payload?.delta;
        if (delta?.kind === 'turn:created' && delta.turn?.id) {
          const turnId = String(delta.turn.id);
          if (delta.turn.metadata?.runId) {
            turnToRun.set(turnId, String(delta.turn.metadata.runId));
          }
          if (Array.isArray(delta.turn.metadata?.toolConfirmations) && delta.turn.metadata.toolConfirmations.length > 0) {
            confirmationTurnIds.push(turnId);
          }
        }
        if (delta?.kind === 'turn:metadata' && delta.turnId) {
          const turnId = String(delta.turnId);
          if (delta.patch?.runId) {
            turnToRun.set(turnId, String(delta.patch.runId));
          }
          if (Array.isArray(delta.patch?.toolConfirmations) && delta.patch.toolConfirmations.length > 0) {
            confirmationTurnIds.push(turnId);
          }
        }
      }
    });
  });
  const confirmationCountForRun = (runId: string) =>
    confirmationTurnIds.filter(turnId => turnToRun.get(turnId) === runId).length;

  const startRun = async (prompt: string) => {
    const started = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname.endsWith('/plugins/agents/run'));
    await composer.fill(prompt);
    await composer.press('Enter');
    const { data: { runId } } = await (await started).json();
    expect(runId).toBeTruthy();
    return String(runId);
  };

  // Run 1: approve Accept edits in chat and verify fs_write succeeded.
  const run1 = await startRun('Create a file .session-grant-check.txt containing ok using fs_write.');
  await expect(panel).toBeVisible({ timeout: 30000 });
  await panel.getByRole('button', { name: 'Accept edits in chat', exact: true }).click();
  await expect(panel).toBeHidden({ timeout: 10000 });
  await expect.poll(() => completions.filter(c => c.runId === run1).length, { timeout: 45000 }).toBe(1);
  const steps1 = completions.find(c => c.runId === run1)?.turn?.steps.filter(s => s.type === 'tool_use' && s.toolName === 'fs_write') ?? [];
  expect(steps1.some(s => s.success === true)).toBe(true);
  expect(confirmationCountForRun(run1)).toBeGreaterThanOrEqual(1);
  await expect(page.getByRole('button', { name: 'Tool access' })).toContainText('Ask · Edits', { timeout: 20000 });
  await expect(page.getByRole('button', { name: 'Tool access' })).toBeEnabled({ timeout: 30000 });

  // Run 2: second ordinary write must succeed with zero confirmation events.
  const run2 = await startRun('Create a file .session-grant-check-2.txt containing ok2 using fs_write.');
  await expect.poll(() => completions.filter(c => c.runId === run2).length, { timeout: 45000 }).toBe(1);
  const steps2 = completions.find(c => c.runId === run2)?.turn?.steps.filter(s => s.type === 'tool_use' && s.toolName === 'fs_write') ?? [];
  expect(steps2.some(s => s.success === true)).toBe(true);
  expect(confirmationCountForRun(run2)).toBe(0);
  await expect(page.getByRole('button', { name: 'Tool access' })).toBeEnabled({ timeout: 30000 });

  // Resetting for this chat must clear the badge and restore prompting on Run 3.
  await page.getByRole('button', { name: 'Tool access' }).click();
  await expect(page.getByText('Active in this chat')).toBeVisible();
  await page.getByRole('button', { name: 'Reset for this chat', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Tool access' })).not.toContainText('Edits', { timeout: 10000 });
  await page.getByRole('button', { name: 'Tool access' }).click();

  const run3 = await startRun('Create a file .session-grant-check-3.txt containing ok3 using fs_write.');
  await expect(panel).toBeVisible({ timeout: 30000 });
  await panel.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(panel).toBeHidden({ timeout: 10000 });
  await expect.poll(() => completions.filter(c => c.runId === run3).length, { timeout: 45000 }).toBe(1);
  const steps3 = completions.find(c => c.runId === run3)?.turn?.steps.filter(s => s.type === 'tool_use' && s.toolName === 'fs_write') ?? [];
  expect(steps3.some(s => s.success === false)).toBe(true);
  expect(confirmationCountForRun(run3)).toBeGreaterThanOrEqual(1);
});
