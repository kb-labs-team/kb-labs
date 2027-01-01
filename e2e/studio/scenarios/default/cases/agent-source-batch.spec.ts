import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

test('review all source files before allowing one operation @S-369.17', async ({ page }) => {
  const runner = process.env.KB_TEST_EDIT_BATCH;
  test.skip(!runner, 'Requires a disposable project and the configured local runner');
  expect(['native', 'codex']).toContain(runner);
  test.setTimeout(150000);
  await openInstalledStudio(page, '/p/agent');
  const button = (name: string) => page.getByRole('button', { name }).first();
  await button('Access profile').click();
  await page.getByText('Dev', { exact: true }).last().click();
  await button('Access profile').click();
  if (runner === 'codex') {
    await button('Model settings').click();
    await page.getByText('Codex CLI', { exact: true }).last().click();
    await button('Model settings').click();
  }
  await expect(button('Tool access')).toContainText('Ask');
  const files = ['demo.ts', 'demo.test.ts'].map(name => '.kb/plugins/review-demo/src/' + name);
  const completed: { runId: string; turn?: { steps: { toolName?: string; success?: boolean }[]; metadata: { fileChanges?: {filePath: string}[] } } }[] = [];
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    const message = JSON.parse(payload.toString());
    if (message.type === 'run:completed') completed.push(message.payload);
  }));
  const composer = page.getByPlaceholder('Message the agent...', { exact: false }).first();
  const started = page.waitForResponse(r => r.request().method() === 'POST'
    && new URL(r.url()).pathname.endsWith('/plugins/agents/run'));
  await composer.fill('Write exactly two files in a single fs_write call using additionalFiles. Paths ' +
    files.join(' and ') + '. Use export const sampleValue = 11 in each. No other operations. Then report.');
  await composer.press('Enter');
  const run = await started;
  expect(run.request().postDataJSON().backendId ?? 'native').toBe(runner);
  const { data: { runId } } = await run.json();
  const panel = page.getByRole('region', { name: 'Tool approval' });
  for (const file of files) await expect(panel).toContainText(file, { timeout: 45000 });
  await expect(panel).not.toContainText('sampleValue');
  await panel.getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect.poll(() => completed.find(event => event.runId === runId)?.turn?.metadata.fileChanges
    ?.map(change => change.filePath).sort(), { timeout: 45000 }).toEqual([...files].sort());
  const steps = completed.find(event => event.runId === runId)?.turn?.steps ?? [];
  expect(steps.filter(step => step.toolName === 'fs_write' && step.success)).toHaveLength(1);
  expect(steps.filter(step => step.toolName === 'report' && step.success === false)).toEqual([]);
  await expect(panel).toBeHidden();
});
