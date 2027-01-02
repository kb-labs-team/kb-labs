import { test, expect, type Page } from '@playwright/test';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' || process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const projectAId = process.env.KB_STUDIO_PROJECT_ID;
const projectBId = process.env.KB_STUDIO_PROJECT_B_ID;
const projectAName = process.env.KB_STUDIO_PROJECT_A_NAME ?? process.env.KB_STUDIO_PROJECT_NAME;
const projectBName = process.env.KB_STUDIO_PROJECT_B_NAME;

async function signInIfSecured(page: Page) {
  if (process.env.KB_ACCESS_MODE === 'secured') {
    await page.goto(`${gateway}/`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Email').fill(process.env.KB_STUDIO_ADMIN_EMAIL!);
    await page.getByLabel('Password').fill(process.env.KB_STUDIO_ADMIN_PASSWORD!);
    await page.getByRole('button', { name: /sign in|log in/i }).click();
    await expect(page).not.toHaveURL(/\/login$/);
  }
}

async function openProject(page: Page, targetProjectId: string, path: string) {
  await signInIfSecured(page);
  await page.addInitScript((id) => localStorage.setItem('kb-studio-active-project', id), targetProjectId);
  await page.goto(`${gateway}${path}`, { waitUntil: 'domcontentloaded' });
}

test('Marketplace installed plugins shows platform-scoped plugins when project has none @S-182.16', async ({ page }) => {
  test.skip(!enabled, 'Requires the isolated live Studio journey environment');
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must identify the empty project').toBeTruthy();

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => pageErrors.push(err.message));

  await openProject(page, projectBId!, '/marketplace');
  const nav = page.getByRole('navigation', { name: 'Marketplace navigation' });
  await nav.getByRole('link', { name: 'Installed', exact: true }).click();
  await expect(nav.getByRole('link', { name: 'Installed', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.getByText('Plugins', { exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Platform plugins' })).toBeVisible();
  await expect(page.getByText('Platform', { exact: false }).first()).toBeVisible();

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Observability log row expands and collapses via keyboard activation @S-270.7', async ({ page }) => {
  test.skip(!enabled, 'Requires the isolated live Studio journey environment');
  expect(projectAId, 'KB_STUDIO_PROJECT_ID must identify project A').toBeTruthy();

  const logsResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname.endsWith('/rest/logs') && response.status() === 200;
  });
  await openProject(page, projectAId!, `/observability/logs?mode=history&projectId=${encodeURIComponent(projectAId!)}`);
  const response = await logsResponse;
  expect(response.ok()).toBe(true);
  await expect(page.getByRole('heading', { name: 'Logs', exact: true })).toBeVisible();

  const row = page.locator('[data-log-row-index] button[aria-expanded]').first();
  await expect(row).toBeVisible();
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('pre, code').first()).toBeVisible();

  await page.keyboard.press('Enter');
  await expect(row).toHaveAttribute('aria-expanded', 'false');
});

test('Agents task starts with default orchestrator in selected project @S-337.5', async ({ page }) => {
  test.skip(!enabled, 'Requires the isolated live Studio journey environment');
  expect(projectAId, 'KB_STUDIO_PROJECT_ID must identify project A').toBeTruthy();

  await openProject(page, projectAId!, '/p/agent');
  const expectedPath = projectServicePath(projectAId!, 'rest', 'plugins/agents/run');
  const runPromise = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === expectedPath,
  );
  const input = page.getByPlaceholder('Message the agent...', { exact: false }).first();
  await expect(input).toBeVisible();
  await input.fill(`default-orchestrator-check-${Date.now()}`);
  await input.press('Enter');

  const response = await runPromise;
  expect(response.status()).toBeLessThan(300);
  const reqBody = response.request().postDataJSON() as { agentId?: string };
  expect(reqBody?.agentId).toBe('orchestrator');

  const body = await response.json() as {
    data?: { sessionId?: string; session?: { id?: string; projectId?: string }; projectId?: string };
    sessionId?: string;
  };
  const sessionId = body.data?.sessionId ?? body.data?.session?.id ?? body.sessionId;
  expect(sessionId, 'POST plugins/agents/run must return a sessionId').toBeTruthy();

  const sessionRes = await page.request.get(
    `${gateway}${projectServicePath(projectAId!, 'rest', `plugins/agents/sessions/${encodeURIComponent(sessionId!)}`)}`,
  );
  expect(sessionRes.ok(), `Expected Project A to own session ${sessionId}`).toBe(true);
});

test('Switching Studio project closes previous Agent session and isolates state @S-337.6', async ({ page }) => {
  test.skip(!enabled, 'Requires the isolated live Studio journey environment');
  expect(projectAId, 'KB_STUDIO_PROJECT_ID must identify project A').toBeTruthy();
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must identify project B').toBeTruthy();
  expect(projectAName, 'Project A name is required').toBeTruthy();
  expect(projectBName, 'Project B name is required').toBeTruthy();

  const runPathA = projectServicePath(projectAId!, 'rest', 'plugins/agents/run');
  const wsPrefixA = projectServicePath(projectAId!, 'rest', 'plugins/agents/');
  const projectBRequests: string[] = [];
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith(projectServicePath(projectBId!, 'rest', 'plugins/agents/'))) {
      projectBRequests.push(pathname);
    }
  });

  await openProject(page, projectAId!, '/p/agent');
  const runPromise = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === runPathA,
  );
  const input = page.getByPlaceholder('Message the agent...', { exact: false }).first();
  await expect(input).toBeVisible();
  await input.fill(`project-switch-isolation-${Date.now()}`);
  await input.press('Enter');
  const runResponse = await runPromise;
  expect(runResponse.status()).toBeLessThan(300);
  const runBody = await runResponse.json() as {
    data?: { sessionId?: string; session?: { id?: string } };
    sessionId?: string;
  };
  const sessionAId = runBody.data?.sessionId ?? runBody.data?.session?.id ?? runBody.sessionId;
  expect(sessionAId, 'Project A run must return a valid sessionId').toBeTruthy();

  const expectedPathA = projectServicePath(
    projectAId!,
    'rest',
    `ws/plugins/agents/session/${encodeURIComponent(sessionAId!)}`,
  );
  let receivedFramesA: string[] = [];
  const wsPromise = page.waitForEvent('websocket', ws => {
    if (new URL(ws.url()).pathname !== expectedPathA) return false;
    receivedFramesA = [];
    ws.on('framereceived', ({ payload }) => {
      receivedFramesA.push(typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8'));
    });
    return true;
  });
  await page.goto(`${gateway}/p/agent?session=${encodeURIComponent(sessionAId!)}`, { waitUntil: 'domcontentloaded' });
  const socketA = await wsPromise;
  expect(new URL(socketA.url()).pathname).toBe(expectedPathA);
  await expect.poll(() => receivedFramesA.some(frame => {
    try {
      const message = JSON.parse(frame);
      return message.type === 'conversation:snapshot' && message.payload?.sessionId === sessionAId;
    } catch {
      return false;
    }
  }), { message: `Agents WebSocket should deliver the ${sessionAId} snapshot` }).toBe(true);
  const closedA = socketA.waitForEvent('close');

  const activeProject = page.getByRole('button', { name: /Active project:/ });
  await activeProject.click();
  await page.getByRole('menuitem', { name: projectBName!, exact: true }).click();
  await closedA;

  expect(projectBRequests.some(p => p.includes(wsPrefixA))).toBe(false);
  expect(new URL(page.url()).searchParams.get('session')).not.toBe(sessionAId);
  await expect(page.getByRole('button', { name: `Active project: ${projectBName}` })).toBeVisible();
});

test('Studio Agent completes a background run in its open conversation @S-141.8', async ({ page }) => {
  test.skip(!enabled || process.env.KB_STUDIO_LIVE_LLM !== '1', 'Requires an isolated Studio project with a live LLM');
  test.setTimeout(120_000);
  expect(projectAId).toBeTruthy();
  await openProject(page, projectAId!, '/p/agent');
  const input = page.getByPlaceholder('Message the agent...', { exact: false }).first();
  await input.fill('Reply with only the sum of 715 and 208 as digits.');
  const run = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === projectServicePath(projectAId!, 'rest', 'plugins/agents/run'));
  await input.press('Enter');
  const response = await run;
  expect(response.ok()).toBe(true);
  expect((await response.json()).data).toMatchObject({
    status: 'started', sessionId: expect.any(String), runId: expect.any(String),
  });
  await expect(page.getByText('923', { exact: true }).first()).toBeVisible({ timeout: 90_000 });
});

test('local Studio can approve a project MCP read once @S-369.11 @S-374.14', async ({ page }) => {
  test.skip(!enabled || process.env.KB_STUDIO_LIVE_MCP !== '1' || process.env.KB_ACCESS_MODE === 'secured',
    'Requires local Studio, a live model and the explicitly approved project logs tool');
  test.setTimeout(120_000);
  expect(projectAId).toBeTruthy();
  await openProject(page, projectAId!, '/p/agent');
  const input = page.getByPlaceholder('Message the agent...', { exact: false }).first();
  await input.fill('Read project warning and error counts through the built-in project tools for 2026-01-01T10:00:00Z to 2026-01-01T10:01:00Z. Reply LOG_READ_OK if it succeeded. Do not write anything.');
  await input.press('Enter');
  const approval = page.getByRole('region', { name: 'Tool approval' });
  await expect(approval).toContainText('kb-labs__logs_summary', { timeout: 60_000 });
  const answer = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === projectServicePath(projectAId!, 'rest', 'activity/activity.interaction.answer'));
  await approval.getByRole('button', { name: 'Allow once' }).click();
  expect((await answer).status()).toBe(200);
  await expect(page.getByText('LOG_READ_OK', { exact: true }).first()).toBeVisible({ timeout: 50_000 });
});

test('project CLI uses the Studio MCP selection and accepts one Activity decision @S-374.12 @S-374.14', async ({ page }) => {
  const checkout = process.env.KB_STUDIO_CLI_CHECKOUT;
  test.skip(!enabled || !checkout || process.env.KB_STUDIO_LIVE_MCP !== '1' || process.env.KB_ACCESS_MODE !== 'local',
    'Requires an isolated local stand checkout with the project logs tool explicitly enabled');
  test.setTimeout(150_000);
  const { randomUUID } = await import('node:crypto');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const stand = join(__dirname, '../../../../../scripts/dev-stand.sh');
  const port = new URL(gateway).port;
  expect(projectAId).toBeTruthy();
  expect(new URL(gateway).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const session = 'cli-mcp-' + randomUUID();
  const events = join(checkout!, '.kb/agents/sessions', session, 'events.ndjson');
  const cli = promisify(execFile)(stand, [
    'kb', '--net-offset', String(Number(port) - 4000), 'agent', 'run', '--session-id=' + session,
    '--tool-policy=ask', '--timeout=110', '--json',
    '--task=Read project warning and error counts through the built-in project tools for 2026-01-01T10:00:00Z to 2026-01-01T10:01:00Z. Reply LOG_READ_OK if it succeeded. Do not write anything.',
  ], { cwd: checkout, timeout: 125_000 }).then(({ stdout }) => JSON.parse(stdout), () => null);
  const trace = async () => (await readFile(events, 'utf8').catch(() => '')).split('\n')
    .filter(line => line.endsWith('}')).map(line => JSON.parse(line));
  const pending = async () => (await trace()).find(event => event.type === 'tool:confirmation' && event.data.pending);
  await expect.poll(async () => (await pending())?.data.interaction.toolName, { timeout: 60_000 }).toBe('kb-labs__logs_summary');
  const { id } = (await pending()).data.interaction;
  expect((await trace()).find(event => event.type === 'agent:start')?.data.maxIterations).toBe(50);
  const call = (await trace()).find(event => event.type === 'tool:start');
  expect(call.data).toMatchObject({ toolName: 'kb-labs__logs_summary', metadata: { mcpServerId: 'kb-labs' } });
  await openProject(page, projectAId!, '/p/activity?record=' + encodeURIComponent(id));
  const details = page.getByRole('complementary', { name: 'Activity details' });
  await expect(details).toContainText(id);
  await details.getByRole('button', { name: 'approve', exact: true }).click();
  expect(await cli).toMatchObject({ ok: true, data: { success: true, sessionId: session } });
  expect(await trace()).toContainEqual(expect.objectContaining({
    type: 'tool:end', data: expect.objectContaining({ toolName: 'kb-labs__logs_summary', success: true }),
  }));
});
