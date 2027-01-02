import { expect, test, type Page } from '@playwright/test';

/**
 * Live unmocked Playwright E2E coverage for ADR-0077 Studio System Host (`S-508.1`–`S-508.3`).
 *
 * Wired into:
 * - `tools/kb-journey/suites/studio/admin-and-settings-local.journey.yaml` (`S-508.1`, `S-508.3`)
 * - `tools/kb-journey/suites/auth/admin-and-settings-secured.journey.yaml` (`S-508.2`)
 *
 * Backend/IPC/subprocess coverage (`S-508.4`–`S-508.6`) lives in:
 * - `tools/kb-journey/suites/auth/runner-leases.journey.yaml`
 * - `tools/kb-journey/suites/auth/runner_leases_live_execution_test.go`
 */

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const localEnabled =
  process.env.KB_STUDIO_ADMIN_LOCAL_JOURNEY === '1' ||
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1' ||
  process.env.KB_LIVE_S508_STUDIO === '1';
const securedEnabled =
  process.env.KB_STUDIO_ADMIN_SECURED_JOURNEY === '1' ||
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';

const memberEmail =
  process.env.KB_SECURED_DEV_EMAIL ??
  process.env.KB_STUDIO_MEMBER_EMAIL ??
  process.env.KB_JOURNEY_MEMBER_EMAIL ??
  '';
const memberPassword =
  process.env.KB_SECURED_DEV_PASSWORD ??
  process.env.KB_STUDIO_MEMBER_PASSWORD ??
  process.env.KB_JOURNEY_MEMBER_PASSWORD ??
  '';

async function settle(page: Page, ms = 500): Promise<void> {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(ms);
}

async function login(page: Page, email: string, password: string): Promise<void> {
  await page.goto(`${gateway}/login`);
  await settle(page);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 });
  await settle(page, 600);
}

test('opens host-owned external MCP connect drawer for exact selected runner without leaving Agents settings and navigates on Open full page @S-508.1', async ({ page }) => {
  test.skip(!localEnabled, 'Enabled in local Studio journey');

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/p/agent?view=settings&section=runners`);
  await settle(page, 800);
  await expect(page.getByText(/Agent settings|Настройки агента/i).first()).toBeVisible({ timeout: 20_000 });

  // Select an external CLI runner (Antigravity (AGY) or Codex CLI) as default so its Connect MCP action renders.
  let connectBtn = page.getByRole('button', { name: /Connect KB Labs MCP to|Подключить KB Labs MCP к/i }).first();
  const runnerItem = page.getByRole('listitem').filter({ hasText: /Antigravity \(AGY\)|Codex CLI/i }).first();
  const useDefaultBtn = runnerItem.getByRole('button', { name: /Use as default|По умолчанию/i });
  await expect(connectBtn.or(useDefaultBtn).first()).toBeVisible({ timeout: 10_000 });
  if ((await connectBtn.count()) === 0) {
    await useDefaultBtn.click();
    await settle(page, 600);
    connectBtn = page.getByRole('button', { name: /Connect KB Labs MCP to|Подключить KB Labs MCP к/i }).first();
  }
  await expect(connectBtn).toBeVisible({ timeout: 10_000 });
  const label = (await connectBtn.textContent()) ?? '';
  const expectedClient = /Antigravity|AGY/i.test(label)
    ? 'agy'
    : /Codex/i.test(label)
      ? 'codex'
      : /Claude/i.test(label)
        ? 'claude'
        : /Gemini/i.test(label)
          ? 'gemini'
          : '';
  expect(expectedClient, `Expected Connect button label to identify a CLI client, got "${label}"`).toBeTruthy();

  await connectBtn.click();
  await expect(page).toHaveURL(/\/p\/agent/);

  const drawer = page.locator('[role="dialog"]').first();
  await expect(drawer).toBeVisible();
  const drawerClientPattern =
    expectedClient === 'agy'
      ? /Antigravity|AGY/i
      : expectedClient === 'codex'
        ? /Codex/i
        : expectedClient === 'claude'
          ? /Claude/i
          : /Gemini/i;
  await expect(drawer.getByText(drawerClientPattern).first()).toBeVisible();

  const openFullBtn = drawer.getByRole('button', { name: /Open full page|Открыть полностью/i });
  await expect(openFullBtn).toBeVisible();
  await openFullBtn.click();

  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/account/connections\\?tab=connect&client=${expectedClient}`));
  expect(pageErrors).toEqual([]);
});

test('hides admin.mcp destination for non-admin secured user and prevents unauthorized MCP admin access @S-508.2', async ({ page }) => {
  test.skip(!securedEnabled, 'Enabled in secured Studio journey');
  expect(memberEmail, 'Secured S-508.2 requires non-admin member email env var').toBeTruthy();
  expect(memberPassword, 'Secured S-508.2 requires non-admin member password env var').toBeTruthy();

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, memberEmail, memberPassword);

  await page.goto(`${gateway}/p/agent?view=settings&section=runners`);
  await settle(page, 800);
  await expect(page.getByText(/Agent settings|Настройки агента/i).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: /Platform MCP|MCP платформы/i })).toHaveCount(0);

  await page.goto(`${gateway}/admin/platform/mcp`);
  await settle(page, 600);
  await expect(page.getByRole('heading', { name: /^MCP servers$|^Серверы MCP$/i })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('navigates via typed Studio system bridge buttons and canonical destinations with HTTP 200 and zero page errors @S-508.3', async ({ page }) => {
  test.skip(!localEnabled, 'Enabled in local Studio journey');

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/p/agent?view=settings&section=runners`);
  await settle(page, 800);

  const personalBtn = page.getByRole('button', { name: /Personal MCP servers|Личные MCP-серверы/i }).first();
  await expect(personalBtn).toBeVisible({ timeout: 20_000 });
  await personalBtn.click();
  await expect(page).toHaveURL(/\/account\/connections\?tab=servers/);

  await page.goto(`${gateway}/p/agent?view=settings&section=runners`);
  await settle(page, 600);
  const platformMcpBtn = page.getByRole('button', { name: /Platform MCP|MCP платформы/i }).first();
  await expect(platformMcpBtn).toBeVisible();
  await platformMcpBtn.click();
  await expect(page).toHaveURL(/\/admin\/platform\/mcp/);

  const canonicalDestinations = [
    '/account/tokens',
    '/account/quotas',
    '/admin/platform/quotas',
    '/marketplace/package/@kb-labs/agents',
    '/settings',
  ];
  for (const dest of canonicalDestinations) {
    const res = await page.goto(`${gateway}${dest}`);
    expect(res?.status(), `Expected HTTP 200 for ${dest}`).toBe(200);
    await settle(page, 400);
    await expect(page.locator('h1, h2').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/Page not found|Страница не найдена/i)).toHaveCount(0);
  }
  expect(pageErrors).toEqual([]);
});
