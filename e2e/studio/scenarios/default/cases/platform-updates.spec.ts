import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled =
  process.env.KB_STUDIO_PLATFORM_UPDATES_JOURNEY === '1' ||
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const screenshotDir = process.env.KB_UX_SCREENSHOT_DIR?.trim() || '';

test.skip(!enabled, 'Enabled in live Studio platform updates journey');

async function settle(page: Page, ms = 700) {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(ms);
}

async function saveShot(page: Page, name: string) {
  if (!screenshotDir) {
    return;
  }
  mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, `${name}.png`), fullPage: true });
}

async function setStudioPrefs(page: Page, opts: { theme?: 'dark' | 'light'; locale?: 'en' | 'ru' }) {
  await page.evaluate(({ theme, locale }) => {
    const existing = JSON.parse(window.localStorage.getItem('kb-studio-settings') ?? '{}');
    const appearance = { ...(existing.appearance ?? {}) };
    if (theme) appearance.theme = theme;
    if (locale) appearance.locale = locale;
    window.localStorage.setItem('kb-studio-settings', JSON.stringify({ ...existing, appearance }));
  }, opts);
}

test('Navigation settings reorders pinned apps via buttons and persists across reload @S-395.9', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/settings/navigation`);
  await settle(page, 900);

  // Capture initial state (even before pinning) so we inspect real layout.
  await saveShot(page, 'settings-navigation-desktop-initial');

  const checkboxes = page.getByRole('checkbox', { name: /Pin .+ to sidebar|Закрепить/i });
  const count = await checkboxes.count();
  test.skip(count < 2, 'Requires at least two contributed Apps');

  await checkboxes.nth(0).check();
  await checkboxes.nth(1).check();
  await settle(page, 350);

  const pinnedHeading = page.getByRole('heading', { name: /Pinned on rail|Закреплено на панели/i });
  await expect(pinnedHeading).toBeVisible();

  const before = await page.getByTestId('pinned-nav-row').allTextContents();
  expect(before.length).toBeGreaterThanOrEqual(2);

  await saveShot(page, 'settings-navigation-desktop-pinned-before');

  await page.getByRole('button', { name: /Move pinned .+ down|Переместить закреплённое .+ ниже/i }).first().click();
  await settle(page, 350);

  const afterMove = await page.getByTestId('pinned-nav-row').allTextContents();
  expect(afterMove[0]).toBe(before[1]);
  expect(afterMove[1]).toBe(before[0]);

  await saveShot(page, 'settings-navigation-desktop-pinned-reordered');

  await page.reload();
  await settle(page, 800);
  const afterReload = await page.getByTestId('pinned-nav-row').allTextContents();
  expect(afterReload[0]).toBe(before[1]);
  expect(afterReload[1]).toBe(before[0]);

  // Mobile check: zero horizontal overflow + screenshot
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page, 500);
  const mobileOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(mobileOverflow.scrollWidth, 'Horizontal overflow on mobile /settings/navigation').toBeLessThanOrEqual(mobileOverflow.clientWidth + 1);
  await saveShot(page, 'settings-navigation-mobile');

  // Restore clean state: unpin first item via unpin button
  await page.setViewportSize({ width: 1440, height: 900 });
  await settle(page, 300);
  const unpinButtons = page.getByRole('button', { name: /Unpin|Открепить/i });
  if ((await unpinButtons.count()) > 0) {
    await unpinButtons.first().click();
    await settle(page, 250);
  }
});

test('Administration -> Updates executes real check API and renders cleanly across viewports, themes, and locales @S-474.1 @S-474.7 @S-474.15', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/admin/updates`);
  await settle(page, 900);

  await expect(page.getByRole('heading', { name: /Updates|Обновления/i })).toBeVisible();

  // Verify real Marketplace boundary link exists
  await expect(page.getByRole('link', { name: /Open Marketplace|Открыть Маркетплейс/i })).toBeVisible();

  // Verify real platform liveness beyond /health 200 (updates status, projects, marketplace).
  const updatesApi = await page.request.get(`${gateway}/api/v1/admin/platform/updates`);
  expect(updatesApi.status(), 'GET /api/v1/admin/platform/updates status').toBe(200);
  const updatesPayload = (await updatesApi.json()) as {
    ok?: boolean;
    data?: { currentVersion?: string; deploymentMode?: string; channel?: string };
  };
  expect(updatesPayload.ok).toBe(true);
  expect(typeof updatesPayload.data?.currentVersion).toBe('string');
  expect(typeof updatesPayload.data?.deploymentMode).toBe('string');
  expect(typeof updatesPayload.data?.channel).toBe('string');

  const projectsApi = await page.request.get(`${gateway}/api/v1/projects`);
  expect(projectsApi.status(), 'GET /api/v1/projects status').toBe(200);

  const marketplaceApi = await page.request.get(`${gateway}/api/v1/marketplace/packages?scope=platform`);
  expect(marketplaceApi.status(), 'GET /api/v1/marketplace/packages status').toBe(200);

  // Trigger real HTTP POST /api/v1/admin/platform/updates/check via Check now or Retry
  const checkBtn = page.getByRole('button', { name: /Check now|Проверить сейчас|Retry|Повторить/i }).first();
  if (await checkBtn.isVisible() && await checkBtn.isEnabled()) {
    const checkRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/admin/platform/updates/check') && res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await checkBtn.click();
    const checkResp = await checkRespPromise;
    expect(checkResp.status(), 'Real updates check endpoint status').toBe(200);
    await settle(page, 600);
  }

  // Dark desktop capture (EN)
  await setStudioPrefs(page, { theme: 'dark', locale: 'en' });
  await page.reload();
  await settle(page, 900);
  await expect(page.getByRole('heading', { name: 'Updates', exact: true })).toBeVisible();
  await saveShot(page, 'admin-updates-desktop-dark-en');

  // Light desktop capture (EN)
  await setStudioPrefs(page, { theme: 'light', locale: 'en' });
  await page.reload();
  await settle(page, 900);
  await expect(page.getByRole('heading', { name: 'Updates', exact: true })).toBeVisible();
  await saveShot(page, 'admin-updates-desktop-light-en');

  // Russian dark desktop capture
  await setStudioPrefs(page, { theme: 'dark', locale: 'ru' });
  await page.reload();
  await settle(page, 900);
  await expect(page.getByRole('heading', { name: 'Обновления', exact: true })).toBeVisible();
  await saveShot(page, 'admin-updates-desktop-dark-ru');

  // Viewport overflow checks + screenshots (tablet & mobile)
  for (const vp of [
    { width: 834, height: 1024, name: 'tablet' },
    { width: 390, height: 844, name: 'mobile' },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await settle(page, 600);
    await expect(page.getByRole('heading', { name: 'Обновления', exact: true })).toBeVisible();
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth, `Horizontal overflow on ${vp.name}`).toBeLessThanOrEqual(overflow.clientWidth + 1);
    await saveShot(page, `admin-updates-${vp.name}-dark-ru`);
  }
});
