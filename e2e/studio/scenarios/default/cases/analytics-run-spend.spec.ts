import { test, expect } from '@playwright/test';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import { openInstalledStudio } from '../../installed-studio';

test('AI spend filters by run and separates usage categories @S-370.4', async ({ page }) => {
  const projectId = process.env.KB_ANALYTICS_PLUGIN_PROJECT;
  const runId = process.env.KB_STUDIO_DIAGNOSTIC_RUN_ID;
  test.skip(!projectId || !runId, 'Requires a registered analytics project and seeded workflow run');
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!);
  const reportResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === projectServicePath(projectId!, 'rest', 'plugins/analytics/report')
      && url.searchParams.get('runId') === runId;
  });
  await openInstalledStudio(page, `/p/analytics/llm?runId=${encodeURIComponent(runId!)}`);
  await expect(page.getByRole('textbox', { name: 'Run ID' })).toHaveValue(runId!);
  const response = await reportResponse;
  expect(response.status()).toBe(200);
  const { data } = await response.json() as { data: {
    runId: string;
    current: { calls: number };
    categories: Array<{ category: string; calls: number; tokens: number | null; priced: number }>;
  } };
  expect(data.runId).toBe(runId);
  expect(data.categories.reduce((total, row) => total + row.calls, 0)).toBe(data.current.calls);
  const labels = { main: 'Main execution', child: 'Child tasks', safety: 'Safety checks', compaction: 'Compaction', unknown: 'Unattributed' };
  for (const [category, label] of Object.entries(labels)) {
    const row = data.categories.find(item => item.category === category);
    const line = page.getByText(label, { exact: true }).locator('..');
    await expect(line).toContainText(row ? `${row.tokens ?? 'Unknown'} recorded tokens` : 'No recorded calls');
    if (row && row.priced < row.calls) await expect(line).toContainText('partial or unknown pricing');
  }
});
