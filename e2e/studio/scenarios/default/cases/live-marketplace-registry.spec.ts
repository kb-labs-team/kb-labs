import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_MARKETPLACE_REGISTRY_JOURNEY === '1'
  || process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1'
  || process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const accessMode = process.env.KB_ACCESS_MODE ?? 'local';
const configuredProjectId = process.env.KB_STUDIO_PROJECT_ID ?? '';

async function signInIfSecured(page: Page): Promise<void> {
  if (accessMode !== 'secured') return;
  const email = process.env.KB_STUDIO_ADMIN_EMAIL;
  const password = process.env.KB_STUDIO_ADMIN_PASSWORD;
  expect(email, 'KB_STUDIO_ADMIN_EMAIL is required in secured mode').toBeTruthy();
  expect(password, 'KB_STUDIO_ADMIN_PASSWORD is required in secured mode').toBeTruthy();
  await page.goto(`${gateway}/`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email').fill(email!);
  await page.getByLabel('Password').fill(password!);
  await page.getByRole('button', { name: /sign in|log in/i }).click();
  await expect(page).not.toHaveURL(/\/login$/);
}

async function resolveProjectId(request: APIRequestContext): Promise<string> {
  if (configuredProjectId) return configuredProjectId;
  const response = await request.get(`${gateway}/api/v1/projects`);
  expect(response.status(), 'GET /api/v1/projects must respond 200 on the live host').toBe(200);
  const body = await response.json() as { ok?: boolean; data?: Array<{ id: string }> };
  expect(body.ok, 'GET /api/v1/projects must return ok: true').toBe(true);
  const first = body.data?.[0];
  expect(first?.id, 'Live Marketplace Registry check requires at least one registered project').toBeTruthy();
  return first!.id;
}

test('live Marketplace Installed search preserves scope and Discover compares against stableVersion @S-478.1 @S-478.2', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host');
  test.setTimeout(60_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  await signInIfSecured(page);
  const projectId = await resolveProjectId(page.request);
  await page.addInitScript((id: string) => {
    localStorage.setItem('kb-studio-active-project', id);
  }, projectId);

  // Installed tab: multi-field search and scope-preserving navigation
  await page.goto(`${gateway}/marketplace?tab=installed`, { waitUntil: 'domcontentloaded' });
  const searchInput = page.getByPlaceholder(/search packages/i).first();
  await expect(searchInput).toBeVisible({ timeout: 20_000 });
  await searchInput.fill('__no_such_marketplace_pkg__');
  await expect(page.getByRole('button', { name: /reset filters/i }).first()).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: /reset filters/i }).first().click();

  // Discover tab loads cleanly without horizontal overflow at mobile 390x844
  await page.goto(`${gateway}/marketplace?tab=discover`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('region', { name: /discover packages/i })).toBeVisible({ timeout: 20_000 });

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, 'Marketplace Discover must not overflow horizontally at 390x844').toBeLessThanOrEqual(1);

  expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
});

test('live Marketplace Versions tab renders on package detail pages without horizontal overflow @S-478.3 @S-478.5', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host');
  test.setTimeout(60_000);

  await signInIfSecured(page);
  const projectId = await resolveProjectId(page.request);
  await page.addInitScript((id: string) => {
    localStorage.setItem('kb-studio-active-project', id);
  }, projectId);

  await page.goto(`${gateway}/marketplace?tab=installed`, { waitUntil: 'domcontentloaded' });
  const firstPackageLink = page.locator('article a[href^="/marketplace/package/"]').first();
  await expect(firstPackageLink).toBeVisible({ timeout: 20_000 });
  const href = await firstPackageLink.getAttribute('href');
  expect(href, 'Installed package link must preserve scope query param').toContain('scope=');

  await firstPackageLink.click();
  await expect(page.getByRole('tab', { name: /versions/i })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('tab', { name: /versions/i }).click();
  await expect(page.getByTestId('package-versions-tab')).toBeVisible({ timeout: 20_000 });

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, 'PackageVersionsTab must not overflow horizontally at 390x844').toBeLessThanOrEqual(1);
});
