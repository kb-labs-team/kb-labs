import { test, expect, type Page } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents'), 'Agents is not installed');
});

async function contextFixture(page: Page, incomplete = false, running = false, tokens = 100, options: { unknownWindow?: boolean; pending?: boolean; noSnapshot?: boolean; toolLoading?: 'loaded' | 'fresh'; promptSources?: boolean } = {}) {
  const calls: { path: string; body: unknown }[] = [];
  const state = { tokens, threshold: 1000, autoCompaction: true };
  let contextAvailable = !incomplete;
  await page.route(/\/plugins\/agents\//, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET') calls.push({ path, body: req.postDataJSON() });
    if (path.endsWith('/context')) return route.fulfill({ json: !contextAvailable ? {} : {
      sources: options.noSnapshot ? [] : [{ kind: 'file', name: 'src/example.ts', tokens: 40 },
        ...(options.toolLoading ? [
          { kind: 'base_tool_definition', name: 'fs_read', tokens: 7 },
          ...(options.toolLoading === 'loaded' ? [{ kind: 'dynamic_tool_definition', name: 'selected_tool', tokens: 9 }] : []),
        ] : [{ kind: 'tool_definition', name: 'read_file', tokens: 10 }, { kind: 'tool_definition', name: 'read_file', tokens: 10 }]),
        ...(options.promptSources ? [
          { kind: 'system', name: 'Core instructions', tokens: 5 },
          { kind: 'system', name: 'Runtime guidance', tokens: 2 },
        ] : [{ kind: 'system', name: 'System prompt', tokens: 5 }]),
        { kind: 'instructions', name: 'AGENTS.md', tokens: 2 }, { kind: 'skills', name: 'review', tokens: 3 },
        { kind: 'tool_call', name: 'read_file', tokens: 4 }, { kind: 'mcp_definition', name: 'search', tokens: 5 }, { kind: 'mcp_result', name: 'search', tokens: 5 },
        { kind: 'chat', name: 'Conversation', tokens: options.toolLoading === 'loaded' ? 19 : options.toolLoading === 'fresh' ? 28 : 15 },
        { kind: 'other', name: 'Metadata', tokens: 1 }],
      totalTokens: options.noSnapshot ? null : state.tokens, modelWindowTokens: options.unknownWindow || options.noSnapshot ? null : 2000,
      ...(options.pending ? { proposal: { proposalId: 'proposal-1', summary: 'Condensed context', beforeTokens: 100, afterTokens: 40 } } : {}),
      cache: { status: 'unknown' },
      timeline: options.noSnapshot ? [] : [
        { iteration: 1, timestamp: '2026-12-15T10:00:00Z', totalTokens: 5000, deltaTokens: null,
          sources: [{ kind: 'chat', name: 'Conversation', tokens: 4990 }, { kind: 'tool_definition', name: 'read_file', tokens: 10 }] },
        { iteration: 2, timestamp: '2026-12-15T10:01:00Z', totalTokens: 15000, deltaTokens: 10000,
          sources: [{ kind: 'chat', name: 'Conversation', tokens: 2990 }, { kind: 'tool_definition', name: 'read_file', tokens: 10 }, { kind: 'tool_result', name: 'read_file', tokens: 12000 }] },
        { iteration: 3, timestamp: '2026-12-15T10:02:00Z', totalTokens: 14900, deltaTokens: -100,
          sources: [{ kind: 'chat', name: 'Conversation', tokens: 2900 }, { kind: 'tool_result', name: 'read_file', tokens: 12000 }] },
        { iteration: 4, timestamp: '2026-12-15T10:03:00Z', totalTokens: 14900, deltaTokens: 0,
          sources: [{ kind: 'chat', name: 'Conversation', tokens: 2900 }, { kind: 'tool_result', name: 'read_file', tokens: 12000 }] },
      ],
    } });
    if (path.endsWith('/context-settings')) {
      if (incomplete) return route.fulfill({ json: {} });
      if (req.method() === 'PATCH') Object.assign(state, req.postDataJSON());
      return route.fulfill({ json: { contextSettings: { threshold: state.threshold, autoCompaction: state.autoCompaction } } });
    }
    if (path.endsWith('/compaction')) return route.fulfill({ json: { proposalId: 'proposal-1', summary: 'Condensed context', beforeTokens: 100, afterTokens: 40 } });
    if (path.endsWith('/compaction/proposal-1')) {
      if (req.postDataJSON().apply) state.tokens = 40;
      return route.fulfill({ json: { applied: req.postDataJSON().apply } });
    }
    if (path.endsWith('/branch')) return route.fulfill({ json: { session: { id: 'branch-chat' } } });
    if (path.endsWith('/usage')) return route.fulfill({ json: { categories: {
      main: { inputTokens: 100, outputTokens: 10, cachedTokens: null, costUsd: null },
      child: { inputTokens: 20, outputTokens: 5, cachedTokens: null, costUsd: null },
      safety: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
      compaction: { inputTokens: 10, outputTokens: 3, cachedTokens: null, costUsd: null },
    }, totals: { inputTokens: 130, outputTokens: 18, cachedTokens: null, costUsd: null } } });
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [], total: 0 } });
    return route.fulfill({ json: { sessions: [], total: 0, modelSettings: { tier: 'auto', effort: 'default' } } });
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => ws.send(JSON.stringify({
    type: 'conversation:snapshot', timestamp: 1, payload: { sessionId: 'context-chat', completedTurns: [{
        id: 'earlier-turn', type: 'user', sequence: 1, startedAt: '2026-12-15T10:00:00Z',
        completedAt: '2026-12-15T10:00:00Z', status: 'completed', metadata: { agentId: 'user' },
        steps: [{ id: 'text', type: 'text', timestamp: '2026-12-15T10:00:00Z', role: 'user', content: 'Earlier question' }],
      }],
      activeTurns: [], pendingMessages: [], queueRevision: 0, totalTurns: 0, seq: 0, timestamp: '2026-12-15T10:00:00Z',
      ...(running ? { activeRunId: 'running-1', runStatus: 'running' } : {}) },
  })));
  await openInstalledStudio(page, '/p/agent?session=context-chat');
  return { calls, state, restoreContext: () => { contextAvailable = true; } };
}

test('prompt sources remain inspectable after runtime guidance is added @S-370.11', async ({ page }) => {
  await contextFixture(page, false, false, 100, { promptSources: true });
  await page.getByRole('button', { name: 'Context inspector' }).click();
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await page.getByRole('button', { name: 'Source breakdown' }).click();
  await page.getByRole('button', { name: /System · 2/ }).click();
  await expect(page.getByRole('button', { name: /Core instructions/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Runtime guidance/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Instructions · AGENTS.md/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Skills/ })).toBeVisible();
});

test('empty context rings remain visible and centered in dark theme @S-370.5', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('studio-ui-theme', 'dark'));
  await contextFixture(page, false, false, 0);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const indicator = page.getByRole('button', { name: 'Context inspector' });
  const smallRing = indicator.locator('..').locator('.ant-progress-circle svg').first();
  await expect(smallRing).toBeVisible();
  const buttonBox = await indicator.boundingBox();
  const ringBox = await smallRing.boundingBox();
  expect(ringBox!.width).toBeGreaterThanOrEqual(18);
  expect(Math.abs((ringBox!.y + ringBox!.height / 2) - (buttonBox!.y + buttonBox!.height / 2))).toBeLessThan(2);
  const track = smallRing.locator('circle').first();
  expect(await track.evaluate(element => getComputedStyle(element).stroke)).not.toMatch(/^(none|transparent|rgb\(0, 0, 0\))$/);
  await indicator.click();
  await page.getByRole('button', { name: 'Inspect context' }).click();
  const largeTrack = page.getByRole('dialog', { name: 'Context inspector' }).locator('.ant-progress-circle svg circle').first();
  await expect(largeTrack).toBeVisible();
  expect(await largeTrack.evaluate(element => getComputedStyle(element).stroke)).not.toMatch(/^(none|transparent|rgb\(0, 0, 0\))$/);
});

test('incomplete context responses preserve the conversation and retry @S-370.5', async ({ page }) => {
  const fixture = await contextFixture(page, true);
  const indicator = page.getByRole('button', { name: 'Context inspector' });
  await expect(indicator).toBeVisible();
  await indicator.click();
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await expect(page.getByRole('dialog', { name: 'Context inspector' }).getByText('Estimated context · unknown', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry context' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry compaction settings' })).toBeVisible();
  fixture.restoreContext();
  await page.getByRole('button', { name: 'Retry context' }).click();
  await expect(page.getByText('Cached input: unknown', { exact: true })).toBeVisible();
});

test('context indicator reflects the configured threshold and refreshes after compaction @S-370.5', async ({ page }) => {
  await contextFixture(page);
  const indicator = page.getByRole('button', { name: 'Context inspector' });
  await indicator.focus();
  await expect(page.getByRole('tooltip')).toContainText('100 estimated tokens');
  await expect(page.getByRole('tooltip')).toContainText('1,000 token compaction threshold');
  const indicatorBox = await indicator.boundingBox();
  const sendBox = await page.getByRole('button', { name: 'Send', exact: true }).boundingBox();
  expect(indicatorBox!.x + indicatorBox!.width).toBeLessThanOrEqual(sendBox!.x);
  expect(Math.abs(indicatorBox!.y - sendBox!.y)).toBeLessThan(8);
  await indicator.click();
  await expect(page.getByRole('dialog', { name: 'Context summary' })).toContainText('Model window');
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await expect(page.getByText('Compaction threshold', { exact: true })).toBeVisible();
  const threshold = page.getByRole('spinbutton', { name: 'Compaction threshold' });
  await threshold.fill('2000');
  await page.getByRole('textbox', { name: 'Compaction instructions' }).focus();
  await expect(threshold).toHaveValue('2000');
  await page.getByRole('button', { name: 'Propose compaction' }).click();
  await page.getByRole('button', { name: 'Apply compaction' }).click();
  await expect(page.getByText(/Estimated context.*40 tokens/)).toBeVisible();
  await expect(page.getByText('Cached input: unknown', { exact: true })).toBeVisible();
});

test('context stays beside Stop and is absent for a new chat @S-370.5', async ({ page }) => {
  await contextFixture(page, false, true);
  const indicator = page.getByRole('button', { name: 'Context inspector' });
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await expect(stop).toBeVisible();
  const indicatorBox = await indicator.boundingBox();
  const stopBox = await stop.boundingBox();
  expect(indicatorBox!.x + indicatorBox!.width).toBeLessThanOrEqual(stopBox!.x);
  expect(Math.abs(indicatorBox!.y - stopBox!.y)).toBeLessThan(8);
  await page.getByRole('button', { name: 'New chat' }).click();
  await expect(indicator).toHaveCount(0);
});

test('context and guided compaction expose estimates and preserve decline @S-370.1 @S-370.2 @S-370.8', async ({ page }) => {
  const fixture = await contextFixture(page);
  await page.getByRole('button', { name: 'Context inspector' }).click();
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await expect(page.getByText('src/example.ts', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Source breakdown' }).click();
  const tools = page.getByRole('button', { name: /Tool definitions.*2.*20 tokens/ });
  await expect(tools).toBeVisible();
  await expect(page.getByText('Latest request. Definitions describe available tools, regardless of use.')).toBeVisible();
  await expect(page.getByRole('button', { name: /MCP definitions.*5 tokens/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Tool calls.*4 tokens/ })).toBeVisible();
  await tools.click();
  const repeated = page.getByRole('button', { name: /read_file.*2.*20 tokens/ });
  await expect(repeated).toBeVisible();
  await repeated.click();
  await expect(page.getByText('10 tokens', { exact: true })).toHaveCount(2);
  await page.getByRole('button', { name: /Files.*1.*40 tokens/ }).click();
  await expect(page.getByRole('button', { name: /src\/example\.ts/ })).toBeVisible();
  await expect(page.getByText('Cached input: unknown', { exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Estimated input by category' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Instructions.*2 tokens/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Skills.*3 tokens/ })).toBeVisible();
  await page.getByRole('button', { name: 'Context timeline' }).click();
  await expect(page.getByText('+10,000 tokens', { exact: true })).toBeVisible();
  await expect(page.getByText('-100 tokens', { exact: true })).toBeVisible();
  await expect(page.getByText('Unchanged', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Iteration 2/ }).click();
  await expect(page.getByText('Tool outputs · +12,000 tokens', { exact: true })).toBeVisible();
  await expect(page.getByText('Chat · -2,000 tokens', { exact: true })).toBeVisible();
  await expect(page.getByText('Tool definitions · Unchanged', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Compaction instructions' }).fill('Keep decisions');
  await page.getByRole('button', { name: 'Propose compaction' }).click();
  await expect(page.getByText('Condensed context', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Decline compaction' }).click();
  expect(fixture.calls.some(c => c.path.endsWith('/proposal-1') && (c.body as { apply: boolean }).apply === false)).toBe(true);
});

test('usage preserves unknown costs and separates categories @S-370.4', async ({ page }) => {
  await contextFixture(page);
  await page.getByRole('button', { name: 'Context inspector' }).click();
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await page.getByRole('button', { name: 'Run usage' }).click();
  await expect(page.getByText('Safety checks', { exact: true })).toBeVisible();
  await expect(page.getByText('Unknown', { exact: true }).first()).toBeVisible();
});

test('branching references the selected earlier turn @S-370.3', async ({ page }) => {
  const fixture = await contextFixture(page);
  await page.getByRole('button', { name: 'Branch from turn' }).click();
  await expect(page).toHaveURL(/session=branch-chat/);
  const call = fixture.calls.find(item => item.path.endsWith('/branch'));
  expect(call?.body).toEqual({ turnId: 'earlier-turn' });
});

test('unknown model window uses a labeled trigger and restores pending review @S-370.6 @S-370.2', async ({ page }) => {
  const fixture = await contextFixture(page, false, false, 100, { unknownWindow: true, pending: true });
  const indicator = page.getByRole('button', { name: 'Context inspector' });
  await indicator.focus();
  await expect(page.getByRole('tooltip')).toContainText('1,000 token compaction threshold');
  await indicator.click();
  const summary = page.getByRole('dialog', { name: 'Context summary' });
  await expect(summary).toContainText('Model window · Unknown');
  await expect(summary).toContainText('compaction trigger');
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await expect(page.getByText('Condensed context', { exact: true })).toBeVisible();
  expect(fixture.calls.some(call => call.path.includes('/compaction'))).toBe(false);
  await page.getByRole('button', { name: 'Decline compaction' }).click();
  expect(fixture.calls.some(call => call.path.endsWith('/proposal-1') && (call.body as { apply: boolean }).apply === false)).toBe(true);
});

test('zero occupied input has no invented category percentages @S-370.7', async ({ page }) => {
  await contextFixture(page, false, false, 0);
  await page.getByRole('button', { name: 'Context inspector' }).click();
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await page.getByRole('button', { name: 'Source breakdown' }).click();
  await expect(page.getByText('Category percentages unavailable')).toBeVisible();
  await expect(page.getByRole('img', { name: 'Estimated input by category' })).toHaveCount(0);
});

test('a session without a request snapshot explains when an estimate appears @S-370.5', async ({ page }) => {
  await contextFixture(page, false, false, 0, { noSnapshot: true });
  await page.getByRole('button', { name: 'Context inspector' }).click();
  const summary = page.getByRole('dialog', { name: 'Context summary' });
  await expect(summary).toContainText('No request snapshot yet');
  await expect(summary).toContainText('next model request');
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await expect(page.getByRole('dialog', { name: 'Context inspector' })).toContainText('Estimated context · unknown');
});

test('context separates base and dynamically loaded tools @S-370.9', async ({ page }) => {
  await contextFixture(page, false, false, 100, { toolLoading: 'loaded' });
  await page.getByRole('button', { name: 'Context inspector' }).click();
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await page.getByRole('button', { name: 'Source breakdown' }).click();
  await expect(page.getByRole('button', { name: /Base tool definitions.*7 tokens/ })).toBeVisible();
  const dynamic = page.getByRole('button', { name: /Dynamically loaded tools.*9 tokens/ });
  await expect(dynamic).toBeVisible();
  await dynamic.click();
  await expect(page.getByRole('button', { name: /selected_tool/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /MCP definitions.*5 tokens/ })).toBeVisible();
});

test('fresh run inspector omits tools loaded in earlier runs @S-370.10', async ({ page }) => {
  await contextFixture(page, false, false, 100, { toolLoading: 'fresh' });
  await page.getByRole('button', { name: 'Context inspector' }).click();
  await page.getByRole('button', { name: 'Inspect context' }).click();
  await page.getByRole('button', { name: 'Source breakdown' }).click();
  await expect(page.getByRole('button', { name: /Base tool definitions.*7 tokens/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Dynamically loaded tools/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /MCP definitions.*5 tokens/ })).toBeVisible();
});
