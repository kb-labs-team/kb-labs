import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio';

const sessionId = 'recovery-session';
const runId = 'recovery-run';
const stamp = '2026-12-15T10:00:00Z';
const user = {
  id: 'user-1', type: 'user', sequence: 1, startedAt: stamp, completedAt: stamp,
  status: 'completed', metadata: { agentId: 'user' },
  steps: [{ id: 'text-1', type: 'text', timestamp: stamp, role: 'user', content: 'Inspect fixture' }],
};
const assistant = {
  id: 'assistant-1', type: 'assistant', sequence: 2, startedAt: stamp, completedAt: null,
  status: 'streaming', metadata: { agentId: 'orchestrator', runId },
  steps: [{ id: 'text-2', type: 'text', timestamp: stamp, role: 'assistant', content: 'Tool is running' }],
};

test.beforeEach(async ({ request }) => {
  const plugins = await readStudioRegistry(request);
  test.skip(!plugins.some(plugin => plugin.pluginId === '@kb-labs/agents' || plugin.pluginId === 'agents'),
    'Agents is not installed in this Studio');
});

async function recoveryFixture(page: Page, stopOutcome: 'stopped' | 'already_completed' | 'not_found' = 'stopped') {
  let socket: WebSocketRoute | undefined;
  let output = assistant;
  let active = true;
  const stops: string[] = [];
  let starts = 0;
  await page.route(/\/plugins\/agents\//, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/run')) { starts++; return route.fulfill({ status: 500, json: {} }); }
    if (path.includes('/stop')) {
      stops.push(path);
      active = false;
      return route.fulfill({ json: { stopped: stopOutcome === 'stopped', runId, finalStatus: stopOutcome } });
    }
    if (path.endsWith('/turns')) return route.fulfill({ json: { turns: [user], total: 1 } });
    if (path.endsWith('/sessions')) return route.fulfill({ json: { sessions: [], total: 0 } });
    return route.continue();
  });
  await page.routeWebSocket(/\/ws\/plugins\/agents\/session\//, ws => {
    socket = ws;
    ws.send(JSON.stringify({
      type: 'conversation:snapshot', timestamp: 1,
      payload: { sessionId, completedTurns: [user], activeTurns: active ? [output] : [],
        activeRunId: active ? runId : undefined, totalTurns: 2, seq: 3, timestamp: stamp },
    }));
  });
  await openInstalledStudio(page, '/p/agent?session=' + sessionId);
  return {
    disconnect: async () => { output = { ...assistant, steps: [{ ...assistant.steps[0]!, content: 'Output after disconnect' }] }; await socket?.close({ code: 1011 }); },
    stops, starts: () => starts,
  };
}

test('reconnect reconciles the running conversation once @S-365.4', async ({ page }) => {
  const fixture = await recoveryFixture(page);
  await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
  await fixture.disconnect();
  await expect(page.getByText('Output after disconnect', { exact: true })).toBeVisible();
  await expect(page.getByText('Inspect fixture', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Output after disconnect', { exact: true })).toHaveCount(1);
  expect(fixture.starts()).toBe(0);
});

test('reload restores the owner and stops the running tool @S-365.6', async ({ page }) => {
  const fixture = await recoveryFixture(page);
  await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.poll(() => fixture.stops.length).toBe(1);
  expect(fixture.stops[0]).toContain('/run/' + runId + '/stop');
  expect(fixture.starts()).toBe(0);
});

for (const outcome of ['already_completed', 'not_found'] as const) {
  test(`recovered stop reports ${outcome} without claiming success @S-365.6`, async ({ page }) => {
    const fixture = await recoveryFixture(page, outcome);
    await expect(page.getByText('Tool is running', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(page.getByText(outcome === 'already_completed' ? 'Run already finished' : 'Run was not found', { exact: true })).toBeVisible();
    await expect(page.getByText('Stopped', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    expect(fixture.stops).toHaveLength(1);
    expect(fixture.starts()).toBe(0);
  });
}
