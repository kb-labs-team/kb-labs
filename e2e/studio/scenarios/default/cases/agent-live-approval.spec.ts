import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

test('installed Ask waits for an operator before running Bash @S-369.12', async ({ page }) => {
  test.skip(process.env.KB_TEST_LIVE_AGENT !== '1', 'Requires a configured tool-calling provider and a disposable chat');
  test.setTimeout(120_000);
  await openInstalledStudio(page, '/p/agent');
  await page.getByText('New chat', { exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Tool access' })).toContainText('Ask');
  const composer = page.getByPlaceholder('Message the agent...');
  async function shellOutcomes() {
    const session = new URL(page.url()).searchParams.get('session');
    const project = await page.evaluate(() => localStorage.getItem('kb-studio-active-project'));
    if (!session || !project) return [];
    const path = `/api/v1/projects/${encodeURIComponent(project)}/rest/plugins/agents/sessions/${encodeURIComponent(session)}/turns`;
    const response = await page.request.get(new URL(path, page.url()).href);
    if (!response.ok()) return [];
    const body = await response.json() as { data?: { turns?: { steps?: {
      type: string; toolName?: string; input?: { command?: string }; success?: boolean; output?: unknown;
    }[] }[] } };
    return (body.data?.turns ?? []).flatMap(turn => turn.steps ?? []).filter(step =>
      step.type === 'tool_use' && step.toolName === 'shell_exec' && step.input?.command === 'echo approval-check');
  }

  for (const answer of ['Deny', 'Allow once']) {
    await composer.fill('Call shell_exec exactly once with command "echo approval-check". Do not retry. Then report the result.');
    await composer.press('Enter');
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
    if (answer === 'Deny') {
      await expect.poll(async () => (await shellOutcomes()).some(step => step.success === false), { timeout: 20000 }).toBe(true);
    } else {
      await expect.poll(async () => (await shellOutcomes()).some(step =>
        step.success === true && JSON.stringify(step.output).includes('approval-check')), { timeout: 20000 }).toBe(true);
    }
    await expect(page.getByRole('button', { name: 'Tool access' })).toBeEnabled({ timeout: 20000 });
  }
});
