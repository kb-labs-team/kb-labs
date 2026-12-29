import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

for (const runner of ['native', 'codex']) {
  test('installed Ask waits for an operator before running Bash ' + (runner === 'native' ? '@S-369.12' : '@S-413.5'), async ({ page }) => {
    test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured tool-calling provider and a disposable chat');
    test.setTimeout(180_000);
    await openInstalledStudio(page, '/p/agent');
    await page.getByText('New chat', { exact: true }).first().click();
    await page.getByRole('button', { name: 'Access profile' }).click();
    await page.getByText('Dev', { exact: true }).last().click();
    await page.getByRole('button', { name: 'Access profile' }).click();
    await expect(page.getByRole('button', { name: 'Tool access' })).toContainText('Ask');
    if (runner === 'codex') {
      test.skip(process.env.KB_TEST_CODEX_ASK !== '1', 'Requires local Codex App Server');
      await page.getByRole('button', { name: 'Model settings' }).click();
      await page.getByText('Codex CLI', { exact: true }).last().click();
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
