import { test, expect } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test('AI spend filters by run and separates usage categories @S-370.4', async ({ page, request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/analytics' || p.pluginId === 'analytics'), 'Analytics is not installed');
  const requests: string[] = [];
  await page.route(/\/plugins\/analytics\/report/, route => {
    const url = new URL(route.request().url());
    requests.push(url.href);
    const runId = url.searchParams.get('runId');
    const totals = { calls: 1, priced: 0, tokens: 12, usd: null };
    return route.fulfill({ json: {
      schema: 'kb.llm-report/v1', from: '2026-12-01', to: '2026-12-15', days: 15,
      current: totals, previous: { calls: 0, priced: 0, tokens: 0, usd: null },
      daily: [], models: [], changeUsd: null,
      runId, categories: runId ? [{ category: 'safety', ...totals }] : [],
    } });
  });
  await openInstalledStudio(page, '/p/analytics/llm?runId=run-1');
  await expect(page.getByRole('textbox', { name: 'Run ID' })).toHaveValue('run-1');
  await expect(page.getByText('Safety checks', { exact: true })).toBeVisible();
  expect(requests.some(url => new URL(url).searchParams.get('runId') === 'run-1')).toBe(true);
});
