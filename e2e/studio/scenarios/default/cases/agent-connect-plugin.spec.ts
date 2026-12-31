import { test, expect } from '@playwright/test';
import { openInstalledStudio } from '../../installed-studio';

test('review and connect a generated project plugin from chat @S-488.12', async ({ page }) => {
  test.setTimeout(90000);
  const sessionId = process.env.KB_TEST_LOCAL_PLUGIN_SESSION;
  test.skip(!sessionId || process.env.KB_ACCESS_MODE === 'secured', 'Needs a disposable local completed S-488.5 chat');
  await openInstalledStudio(page, '/p/agent?session=' + encodeURIComponent(sessionId!));
  const card = page.getByRole('region', { name: 'Plugin activation' });
  await expect(card).toContainText('@kb-labs/review-queue', { timeout: 20000 });
  await expect(card).toContainText('.kb/plugins/review-queue');
  await expect(card).toContainText('KB_*');
  const posts: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && ['/api/v1/plugins/link', '/api/v1/marketplace/trust/grant'].includes(path)) posts.push(path);
  });
  await card.getByRole('button', { name: 'Dismiss' }).click();
  await expect(card).toBeHidden();
  await page.reload();
  await expect(card).toBeVisible({ timeout: 20000 });
  expect(posts).toEqual([]);
  await card.getByRole('button', { name: 'Connect plugin' }).click();
  await card.getByRole('link', { name: 'Open plugin' }).click({ timeout: 20000 });
  await expect(page).toHaveURL(/\/p\/review-queue$/);
  await expect(page.locator('tbody tr')).toHaveCount(3, { timeout: 15000 });
  expect(posts).toEqual(['/api/v1/plugins/link', '/api/v1/marketplace/trust/grant']);
});

test('one reviewed write covers both plugin page and test @S-488.14', async ({ page }) => {
  const sessionId = process.env.KB_TEST_CLEAN_PLUGIN_SESSION;
  test.skip(!sessionId || process.env.KB_TEST_CLEAN_PLUGIN_SLUG !== 'activation-funnel'
    || process.env.KB_TEST_REVIEWED_SOURCE !== '1', 'Requires a recorded clean Studio funnel run with Ask');
  const writes: string[] = [];
  page.on('websocket', socket => {
    if (!new URL(socket.url()).pathname.includes('/ws/plugins/agents/session/')) return;
    socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(payload.toString());
      if (message.type !== 'conversation:snapshot' || message.payload.sessionId !== sessionId) return;
      for (const turn of message.payload.completedTurns) {
        if (turn.type !== 'assistant' || turn.status !== 'completed') continue;
        for (const step of turn.steps) {
          if (step.toolName === 'fs_write' && step.success && typeof step.output === 'string') {
            writes.push(step.output);
          }
        }
      }
    });
  });
  await openInstalledStudio(page, '/p/agent?session=' + encodeURIComponent(sessionId!));
  const root = '.kb/plugins/activation-funnel/src/';
  await expect.poll(() => writes.some(output => {
    const paths = output.split('\n').slice(1);
    return paths.every(path => path.startsWith(root))
      && paths.includes(root + 'studio/pages/OverviewPage.tsx')
      && paths.some(path => /\.(?:test|spec)\.tsx?$/.test(path));
  }), { timeout: 15000 }).toBe(true);
});

test('open a verified plugin from a clean installed chat @S-488.13', async ({ page }) => {
  test.setTimeout(90000);
  const sessionId = process.env.KB_TEST_CLEAN_PLUGIN_SESSION;
  const slug = process.env.KB_TEST_CLEAN_PLUGIN_SLUG;
  test.skip(!sessionId || !slug || process.env.KB_ACCESS_MODE === 'secured', 'Needs an unconnected clean S-488.5 or S-488.6 run');
  expect(['review-queue', 'activation-funnel']).toContain(slug);
  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && ['/api/v1/plugins/link', '/api/v1/marketplace/trust/grant'].includes(path)) writes.push(path);
  });
  await openInstalledStudio(page, '/p/agent?session=' + encodeURIComponent(sessionId!));
  const offer = page.getByRole('region', { name: 'Plugin activation' });
  await expect(offer).toContainText('.kb/plugins/' + slug, { timeout: 25000 });
  await page.reload();
  await expect(offer).toContainText('.kb/plugins/' + slug, { timeout: 25000 });
  expect(writes).toEqual([]);
  await offer.getByRole('button', { name: 'Connect plugin' }).click();
  await offer.getByRole('link', { name: 'Open plugin' }).click({ timeout: 25000 });
  await expect(page).toHaveURL(new RegExp('/p/' + slug + '$'));
  expect(writes).toEqual(['/api/v1/plugins/link', '/api/v1/marketplace/trust/grant']);
  if (slug === 'review-queue') {
    const rows = page.locator('tbody tr');
    const all = [/43.*40/, /41.*32/, /42.*25/];
    await expect(rows).toHaveText(all, { timeout: 20000 });
    const filter = page.locator('select').filter({ has: page.locator('option', { hasText: 'Анна' }) });
    await filter.selectOption({ label: 'Анна' });
    await expect(rows).toHaveText(all.slice(0, 2));
    await filter.selectOption({ label: 'Борис' });
    await expect(rows).toHaveText(all.slice(2));
    await filter.selectOption({ index: 0 });
    await expect(rows).toHaveText(all);
  } else {
    await expect(page.getByText(/^50\s*%$/).first()).toBeVisible({ timeout: 20000 });
    for (const count of ['4', '2']) {
      await expect(page.getByText(count, { exact: true }).first()).toBeVisible();
    }
    const toggle = page.locator('summary, button').filter({ hasText: /не публиковал|без публикаци|показать пользователей|скрыть список/i });
    const pending = page.locator('li:visible').filter({ hasText: /^(?:Пользователь\s+)?[a-e]$/ });
    await expect(pending).toHaveCount(0);
    await toggle.click();
    await expect(pending).toHaveText([/^(?:Пользователь\s+)?b$/, /^(?:Пользователь\s+)?e$/]);
    await toggle.click();
    await expect(pending).toHaveCount(0);
  }
});

test('select Codex with Ask in the installed runner picker @S-488.1', async ({ page }) => {
  test.skip(process.env.KB_TEST_CODEX_ASK !== '1', 'Requires an available local Codex runner');
  await openInstalledStudio(page, '/p/agent');
  await page.getByRole('button', { name: 'Model settings' }).click();
  await page.getByText('Codex CLI', { exact: true }).last().click();
  await expect(page.getByText('Codex uses the selected KB Labs tool permissions.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tool access' })).toContainText('Ask');
});
