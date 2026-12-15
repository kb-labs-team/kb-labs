import { test, expect, type Page } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

async function modelFixture(page: Page, options?: {
  capabilities?: { tiers: string[]; efforts: string[]; effortsByTier: Record<string, string[]> };
  effectiveEffort?: string;
}) {
  let settings = { tier: 'auto', effort: 'default' };
  const writes: unknown[] = [];
  await page.route(/\/plugins\/agents\//, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/models/capabilities')) return route.fulfill({ json: options?.capabilities ?? { tiers: ['auto', 'small', 'medium', 'large'], efforts: ['default'], effortsByTier: { small: ['default'], medium: ['default'], large: ['default'] } } });
    if (path.endsWith('/settings')) {
      if (req.method() === 'PATCH') { settings = req.postDataJSON(); writes.push(settings); }
      return route.fulfill({ json: { modelSettings: settings, session: { modelSettings: settings } } });
    }
    if (path.endsWith('/plan')) return route.fulfill({ json: { sessionId: 'model-chat', plan: {
      id: 'plan-v1', task: 'Review changes', status: 'draft', phases: [], updatedAt: '2026-12-15T10:00:00Z',
    }, specMarkdown: '## Detailed specification\n\nChange src/value.ts exactly.', revision: 'rev-1' } });
    if (path.endsWith('/plan/approve')) { writes.push(req.postDataJSON()); return route.fulfill({ json: { plan: { id: 'plan-v1', status: 'approved', task: 'Review changes', phases: [] } } }); }
    if (path.endsWith('/plan/decline')) { writes.push(req.postDataJSON()); return route.fulfill({ json: { revision: 'rev-1', plan: { id: 'plan-v1', status: 'draft' } } }); }
    if (path.endsWith('/plan/execute')) { writes.push(req.postDataJSON()); return route.fulfill({ json: { runId: 'execution' } }); }
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    return route.fulfill({ json: { sessions: [], total: 0 } });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => ws.send(JSON.stringify({
    type: 'conversation:snapshot', timestamp: 1, payload: { sessionId: 'model-chat',
      completedTurns: [{ id: 'model-turn', type: 'assistant', sequence: 1,
        startedAt: '2026-12-15T10:00:00Z', completedAt: '2026-12-15T10:00:01Z', status: 'completed', steps: [],
        metadata: { agentId: 'orchestrator', model: { tier: 'small', effort: options?.effectiveEffort ?? 'default', model: 'fixture-small', reason: 'Automatic routing' } } }],
      activeTurns: [], pendingMessages: [], queueRevision: 0, totalTurns: 0, seq: 0,
      timestamp: '2026-12-15T10:00:00Z' },
  })));
  await openInstalledStudio(page, '/p/agent?session=model-chat');
  return { writes };
}

async function expectResponseDetails(page: Page, effort: string) {
  const button = page.getByRole('button', { name: 'Response details' });
  await button.click();
  const model = page.getByText('fixture-small', { exact: true });
  await expect(model).toBeVisible();
  await expect(page.getByText(effort, { exact: true })).toBeVisible();
  await expect(page.getByText('Automatic routing', { exact: true })).toBeVisible();
  await button.focus();
  await page.keyboard.press('Escape');
  await expect(model).toBeHidden();
  await expect(button).toBeFocused();
}

test('model settings are saved for the selected chat @S-368.1', async ({ page }) => {
  const fixture = await modelFixture(page);
  await page.getByRole('button', { name: 'Model settings' }).click();
  await page.getByRole('radiogroup', { name: 'Model tier' }).getByText('Large', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Model tier' }).getByRole('radio', { name: 'Large', exact: true })).toBeChecked();
  await expect.poll(() => fixture.writes.length).toBeGreaterThan(0);
  await expectResponseDetails(page, 'default');
  await page.reload();
  await page.getByRole('button', { name: 'Model settings' }).click();
  await expect(page.getByRole('radio', { name: 'Large', exact: true })).toBeChecked();
});

test('plan requires review before execution @S-368.3 @S-368.4', async ({ page }) => {
  const fixture = await modelFixture(page);
  await page.getByRole('button', { name: 'Review plan' }).click();
  await expect(page.getByText('Review changes', { exact: true })).toBeVisible();
  await expect(page.getByText('Change src/value.ts exactly.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Execute approved plan' })).toBeDisabled();
  await page.getByRole('button', { name: 'Decline plan' }).click();
  expect(fixture.writes).toEqual([{ revision: 'rev-1' }]);
  await page.getByRole('button', { name: 'Review plan' }).click();
  await page.getByRole('button', { name: 'Approve plan' }).click();
  await page.getByRole('button', { name: 'Execute approved plan' }).click();
  await expect.poll(() => fixture.writes.length).toBe(3);
});

test('reasoning options follow each configured model tier @S-368.1', async ({ page }) => {
  const fixture = await modelFixture(page, {
    capabilities: {
      tiers: ['auto', 'small', 'medium', 'large'],
      efforts: ['default', 'low', 'high'],
      effortsByTier: { small: ['default', 'low'], medium: ['default'], large: ['default', 'high'] },
    },
    effectiveEffort: 'low',
  });
  await expectResponseDetails(page, 'low');
  await page.getByRole('button', { name: 'Model settings' }).click();
  await page.getByRole('radiogroup', { name: 'Model tier' }).getByText('Small', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Model tier' }).getByRole('radio', { name: 'Small', exact: true })).toBeChecked();
  await expect(page.getByRole('radiogroup', { name: 'Reasoning effort' }).getByText('low', { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'high', exact: true })).toHaveCount(0);
  await page.getByRole('radiogroup', { name: 'Reasoning effort' }).getByText('low', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Reasoning effort' }).getByRole('radio', { name: 'low', exact: true })).toBeChecked();
  await page.getByRole('radiogroup', { name: 'Model tier' }).getByText('Medium', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Model tier' }).getByRole('radio', { name: 'Medium', exact: true })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'low', exact: true })).toHaveCount(0);
  await page.getByRole('radiogroup', { name: 'Model tier' }).getByText('Large', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Model tier' }).getByRole('radio', { name: 'Large', exact: true })).toBeChecked();
  await expect(page.getByRole('radiogroup', { name: 'Reasoning effort' }).getByText('high', { exact: true })).toBeVisible();
  await page.getByRole('radiogroup', { name: 'Reasoning effort' }).getByText('high', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Reasoning effort' }).getByRole('radio', { name: 'high', exact: true })).toBeChecked();
  await expect.poll(() => fixture.writes.at(-1)).toEqual({ tier: 'large', effort: 'high' });
  expect(fixture.writes).toContainEqual({ tier: 'medium', effort: 'default' });
});
