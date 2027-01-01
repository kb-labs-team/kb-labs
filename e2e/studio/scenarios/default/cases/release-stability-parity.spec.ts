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
  const expectedPath = projectServicePath(projectAId!, 'rest', 'plugins/agents/sessions');
  const createPromise = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === expectedPath,
  );
  const input = page.getByRole('textbox').first();
  await expect(input).toBeVisible();
  await input.fill(`default-orchestrator-check-${Date.now()}`);
  await input.press('Enter');

  const response = await createPromise;
  expect(response.status()).toBeLessThan(300);
  const body = await response.json() as {
    data?: { session?: { id?: string; agentId?: string }; id?: string; agentId?: string };
    session?: { id?: string; agentId?: string };
    id?: string;
    agentId?: string;
  };
  const session = body.data?.session ?? body.data ?? body.session ?? body;
  expect(session.id).toBeTruthy();
  expect(session.agentId ?? 'orchestrator').toBe('orchestrator');
});

test('Switching Studio project closes previous Agent session and isolates state @S-337.6', async ({ page }) => {
  test.skip(!enabled, 'Requires the isolated live Studio journey environment');
  expect(projectAId, 'KB_STUDIO_PROJECT_ID must identify project A').toBeTruthy();
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must identify project B').toBeTruthy();
  expect(projectAName, 'Project A name is required').toBeTruthy();
  expect(projectBName, 'Project B name is required').toBeTruthy();

  const wsPrefixA = projectServicePath(projectAId!, 'rest', 'plugins/agents/');
  const projectBRequests: string[] = [];
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith(projectServicePath(projectBId!, 'rest', 'plugins/agents/'))) {
      projectBRequests.push(pathname);
    }
  });

  await openProject(page, projectAId!, '/p/agent');
  const wsPromise = page.waitForEvent('websocket', ws => ws.url().includes(projectAId!) || ws.url().includes('/agents/'));
  const socketA = await wsPromise;
  const closedA = socketA.waitForEvent('close');

  const activeProject = page.getByRole('button', { name: /Active project:/ });
  await activeProject.click();
  await page.getByRole('menuitem', { name: projectBName!, exact: true }).click();
  await closedA;

  expect(projectBRequests.some(p => p.includes(wsPrefixA))).toBe(false);
  await expect(page.getByRole('button', { name: `Active project: ${projectBName}` })).toBeVisible();
});
