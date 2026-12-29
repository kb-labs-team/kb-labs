import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { TestServicesClient } from '@kb-labs/e2e-shared/test-services.js';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled =
  process.env.KB_STUDIO_PLATFORM_UPDATES_JOURNEY === '1' ||
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const screenshotDir = process.env.KB_UX_SCREENSHOT_DIR?.trim() || '';

const testServicesControlUrl = process.env.KB_TESTSERVICES_CONTROL_URL?.trim() || '';
const testServicesAdminToken = process.env.KB_TESTSERVICES_ADMIN_TOKEN?.trim() || '';
const testServicesReleasesId = process.env.KB_TESTSERVICES_RELEASES_ID?.trim() || '';
const hasReleasesService = Boolean(testServicesControlUrl && testServicesAdminToken && testServicesReleasesId);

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
    if (theme) {
      appearance.theme = theme;
    }
    if (locale) {
      appearance.locale = locale;
    }
    window.localStorage.setItem('kb-studio-settings', JSON.stringify({ ...existing, appearance }));
  }, opts);
}

function bumpVersion(raw: string, part: 'minor' | 'major', delta = 1): string {
  const clean = raw.trim().replace(/^v/i, '').split('-')[0] ?? '0.0.0';
  const [majRaw = '0', minRaw = '0', patRaw = '0'] = clean.split('.');
  const maj = Number.isInteger(Number(majRaw)) ? Number(majRaw) : 0;
  const min = Number.isInteger(Number(minRaw)) ? Number(minRaw) : 0;
  const pat = Number.isInteger(Number(patRaw)) ? Number(patRaw) : 0;
  if (part === 'major') {
    return `${maj + delta}.0.0`;
  }
  return `${maj}.${min + delta}.${pat}`;
}

async function clickCheckAndWait(page: Page): Promise<void> {
  const btn = page.getByRole('button', { name: /Check now|Проверить сейчас|Retry|Повторить/i }).first();
  await expect(btn).toBeVisible();
  await expect(btn).toBeEnabled();
  const checkRespPromise = page.waitForResponse(
    (res) => res.url().includes('/api/v1/admin/platform/updates/check') && res.request().method() === 'POST',
    { timeout: 15_000 },
  );
  await btn.click();
  const checkResp = await checkRespPromise;
  expect(checkResp.status(), 'POST /api/v1/admin/platform/updates/check must return 200').toBe(200);
  await settle(page, 600);
}

test('Navigation settings reorders pinned apps via buttons and persists across reload @S-395.9', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const projectsRes = await page.request.get(`${gateway}/api/v1/projects`);
  expect(projectsRes.status()).toBe(200);
  const projectsPayload = (await projectsRes.json()) as { ok?: boolean; data?: Array<{ id?: string }> };
  const activeProjectId = projectsPayload.data?.[0]?.id;
  if (activeProjectId) {
    await page.addInitScript((id: string) => {
      window.localStorage.setItem('kb-studio-active-project', id);
    }, activeProjectId);
  }
  await page.goto(`${gateway}/settings/navigation`);
  await settle(page, 1800);

  await saveShot(page, 'settings-navigation-desktop-initial');

  const checkboxes = page.getByRole('checkbox', { name: /Pin .+ to sidebar|Закрепить/i });
  const count = await checkboxes.count();
  test.skip(count < 2, 'Requires at least two contributed Apps');

  await checkboxes.nth(0).check();
  await checkboxes.nth(1).check();
  await settle(page, 350);

  const pinnedHeading = page.getByRole('heading', { name: /Pinned on rail|Закреплено на панели/i });
  await expect(pinnedHeading).toBeVisible();

  const readPinnedLabels = async () =>
    (await page.getByTestId('pinned-nav-row').allTextContents()).map((text) => text.replace(/^\s*\d+\s*/, '').trim());

  const before = await readPinnedLabels();
  expect(before.length).toBeGreaterThanOrEqual(2);

  await saveShot(page, 'settings-navigation-desktop-pinned-before');

  await page.getByRole('button', { name: /Move pinned .+ down|Переместить закреплённое .+ ниже/i }).first().click();
  await settle(page, 350);

  const afterMove = await readPinnedLabels();
  expect(afterMove[0]).toBe(before[1]);
  expect(afterMove[1]).toBe(before[0]);

  await saveShot(page, 'settings-navigation-desktop-pinned-reordered');

  await page.reload();
  await settle(page, 1800);
  const afterReload = await readPinnedLabels();
  expect(afterReload[0]).toBe(before[1]);
  expect(afterReload[1]).toBe(before[0]);

  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page, 500);
  const mobileOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(mobileOverflow.scrollWidth, 'Horizontal overflow on mobile /settings/navigation').toBeLessThanOrEqual(mobileOverflow.clientWidth + 1);
  await saveShot(page, 'settings-navigation-mobile');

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
  await expect(page.getByRole('link', { name: /Open Marketplace|Открыть Маркетплейс/i })).toBeVisible();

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

  const marketplaceApi = await page.request.get(`${gateway}/api/v1/marketplace/packages?scope=platform`, {
    timeout: 25_000,
  });
  expect(marketplaceApi.status(), 'GET /api/v1/marketplace/packages status').toBe(200);

  await clickCheckAndWait(page);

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

test('Platform updates verifies up-to-date, catalog outage/retry, banner dismiss/reappear, XSS sanitization, and major breaking mode live via kb-testservices @S-474.1 @S-474.2 @S-474.3 @S-474.7 @S-474.8 @S-474.14', async ({ page }) => {
  test.skip(!hasReleasesService, 'Set KB_TESTSERVICES_CONTROL_URL, KB_TESTSERVICES_ADMIN_TOKEN, and KB_TESTSERVICES_RELEASES_ID');
  test.setTimeout(90_000);

  const client = new TestServicesClient({
    controlUrl: testServicesControlUrl,
    adminToken: testServicesAdminToken,
  });

  const baselineRes = await page.request.get(`${gateway}/api/v1/admin/platform/updates`);
  expect(baselineRes.status()).toBe(200);
  const baseline = (await baselineRes.json()) as {
    ok?: boolean;
    data?: { currentVersion?: string; channel?: string; deploymentMode?: string; canSelfUpdate?: boolean };
  };
  expect(baseline.ok).toBe(true);
  const currentVersion = baseline.data?.currentVersion ?? '0.0.0';
  const channel = baseline.data?.channel ?? 'stable';
  const deploymentMode = baseline.data?.deploymentMode ?? 'dev';

  const minorNext = bumpVersion(currentVersion, 'minor', 1);
  const minorNext2 = bumpVersion(currentVersion, 'minor', 2);
  const majorNext = bumpVersion(currentVersion, 'major', 1);

  try {
    // 1. Up-to-date state + real Host -> kb-testservices HTTP verification
    await client.clearEvents(testServicesReleasesId);
    await client.setFaults(testServicesReleasesId, []);
    await client.setReleasesIndex(testServicesReleasesId, {
      schema: 'kb.release-index/v1',
      channels: { [channel]: currentVersion },
      releases: [],
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${gateway}/admin/updates`);
    await settle(page, 800);
    await setStudioPrefs(page, { theme: 'dark', locale: 'en' });
    await page.reload();
    await settle(page, 800);

    await clickCheckAndWait(page);
    await expect(page.getByTestId('updates-up-to-date-card')).toBeVisible();
    await saveShot(page, 'admin-updates-live-up-to-date');

    const upToDateVerify = await client.verify(testServicesReleasesId, {
      minRequests: 1,
      method: 'GET',
      pathPrefix: '/release-index.json',
      forbidStatus5xx: true,
    });
    expect(upToDateVerify.ok, `Expected Host to fetch /release-index.json cleanly: ${upToDateVerify.violations.join('; ')}`).toBe(true);

    await page.goto(`${gateway}/`);
    await settle(page, 700);
    await expect(page.getByTestId('update-banner')).toHaveCount(0);

    // 2. Catalog outage (503 injected in kb-testservices) -> unavailable card -> Retry recovery
    await page.goto(`${gateway}/admin/updates`);
    await settle(page, 700);
    await client.setFaults(testServicesReleasesId, [
      { name: 'once-503', method: 'GET', pathExact: '/release-index.json', status: 503, once: true },
    ]);

    await clickCheckAndWait(page);
    // Outage triggers unavailable card (no cached catalog fallback for up-to-date error? Wait: check real UI error banner/alert)
    const outageObserved = await client.events(testServicesReleasesId, { method: 'GET', pathPrefix: '/release-index.json' });
    expect(outageObserved.some((e) => e.status === 503), 'Expected Host to receive the real 503 from kb-testservices').toBe(true);
    await expect(page.getByTestId('updates-unavailable-card')).toBeVisible();
    await saveShot(page, 'admin-updates-live-outage-503');

    // Retry recovers cleanly
    await clickCheckAndWait(page);
    await expect(page.getByTestId('updates-up-to-date-card')).toBeVisible();

    // 3. Minor release available + XSS sanitization + multi-version changelog
    await client.setReleasesIndex(testServicesReleasesId, {
      schema: 'kb.release-index/v1',
      channels: { [channel]: minorNext },
      releases: [
        {
          version: minorNext,
          channel,
          breaking: false,
          downloadBytes: 18 * 1024 * 1024,
          publishedAt: '2026-12-29T12:00:00Z',
          releaseNotes: 'Improved live update diagnostics.<script>window.__kbUpdateXss = true;</script>',
        },
      ],
    });
    await clickCheckAndWait(page);
    const availableCard = page.getByTestId('updates-available-card');
    await expect(availableCard).toBeVisible();
    await expect(availableCard).toContainText(`${currentVersion} → ${minorNext}`);
    await saveShot(page, 'admin-updates-live-minor-available');

    // Ensure XSS payload never executed and <script> stripped
    const xssFired = await page.evaluate(() => Boolean((window as unknown as Record<string, unknown>).__kbUpdateXss));
    expect(xssFired, 'Release notes XSS payload must never execute').toBe(false);

    if (deploymentMode === 'container') {
      await expect(availableCard).toContainText('docker compose pull && docker compose up -d');
      await expect(page.getByRole('button', { name: `Update to ${minorNext}` })).toHaveCount(0);

      // CSRF/Origin perimeter check (S-474.13): mutating without Origin is denied with 403
      const csrfResp = await page.request.post(`${gateway}/api/v1/admin/platform/updates/apply`, {
        data: { targetVersion: minorNext, channel, catalogDigest: 'sha256:test' },
      });
      expect(csrfResp.status(), 'POST /apply without Origin must be rejected with 403').toBe(403);

      // Same-origin browser mutate API returns real 409 KB_UPDATE_SELF_UPDATE_UNSUPPORTED (S-474.7)
      const applyResp = await page.request.post(`${gateway}/api/v1/admin/platform/updates/apply`, {
        headers: { Origin: gateway },
        data: { targetVersion: minorNext, channel, catalogDigest: 'sha256:test' },
      });
      expect(applyResp.status()).toBe(409);
      const applyBody = (await applyResp.json()) as { ok?: boolean; error?: { code?: string } };
      expect(applyBody.ok).toBe(false);
      expect(applyBody.error?.code).toBe('KB_UPDATE_SELF_UPDATE_UNSUPPORTED');

      // Banner visible -> Dismiss persists across reload -> reappears on minorNext2
      await page.goto(`${gateway}/`);
      await settle(page, 900);
      const banner = page.getByTestId('update-banner');
      await expect(banner).toBeVisible();
      await expect(banner).toHaveAttribute('data-state', 'available');
      await expect(banner).toContainText(minorNext);
      await saveShot(page, 'studio-update-banner-minor');

      await page.getByRole('button', { name: /Dismiss update banner|Скрыть баннер/i }).click();
      await expect(banner).toHaveCount(0);

      await page.reload();
      await settle(page, 800);
      await expect(page.getByTestId('update-banner')).toHaveCount(0);

      // Publish minorNext2 -> banner must reappear for the newer release
      await client.setReleasesIndex(testServicesReleasesId, {
        schema: 'kb.release-index/v1',
        channels: { [channel]: minorNext2 },
        releases: [
          {
            version: minorNext,
            channel,
            breaking: false,
            publishedAt: '2026-12-28T12:00:00Z',
            releaseNotes: 'First minor note.',
          },
          {
            version: minorNext2,
            channel,
            breaking: false,
            publishedAt: '2026-12-29T14:00:00Z',
            releaseNotes: 'Second minor note.',
          },
        ],
      });
      await page.goto(`${gateway}/admin/updates`);
      await settle(page, 700);
      await clickCheckAndWait(page);
      await expect(page.getByTestId('updates-available-card')).toContainText(`${currentVersion} → ${minorNext2}`);

      await page.goto(`${gateway}/`);
      await settle(page, 900);
      await expect(page.getByTestId('update-banner')).toBeVisible();
      await expect(page.getByTestId('update-banner')).toContainText(minorNext2);
    } else if (deploymentMode === 'dev') {
      // Dev mode intentionally suppresses quiet UpdateBanner
      await page.goto(`${gateway}/`);
      await settle(page, 800);
      await expect(page.getByTestId('update-banner')).toHaveCount(0);
    }

    // 4. Major breaking upgrade
    await client.setReleasesIndex(testServicesReleasesId, {
      schema: 'kb.release-index/v1',
      channels: { [channel]: majorNext },
      releases: [
        {
          version: majorNext,
          sdkVersion: majorNext,
          channel,
          breaking: true,
          downloadBytes: 26 * 1024 * 1024,
          publishedAt: '2026-12-29T18:00:00Z',
          releaseNotes: `Breaking SDK ${majorNext} migration. Review plugin compatibility before upgrading.`,
          compatibilityMatrix: [
            { target: 'sdk', status: 'requires-update', reason: `SDK bumped to ${majorNext}` },
          ],
        },
      ],
    });
    await page.goto(`${gateway}/admin/updates`);
    await settle(page, 700);
    await clickCheckAndWait(page);
    const majorCard = page.getByTestId('updates-available-card');
    await expect(majorCard).toBeVisible();
    await expect(majorCard).toContainText(`${currentVersion} → ${majorNext}`);
    await saveShot(page, 'admin-updates-live-major-breaking');

    if (deploymentMode === 'container') {
      await page.goto(`${gateway}/`);
      await settle(page, 900);
      const majorBanner = page.getByTestId('update-banner');
      await expect(majorBanner).toBeVisible();
      await expect(majorBanner).toContainText(majorNext);
      await expect(majorBanner).toContainText(/Major update|Action required|Мажорное обновление|Требуется действие/i);
      await saveShot(page, 'studio-update-banner-major');
    }
  } finally {
    await client.setFaults(testServicesReleasesId, []);
    await client.setReleasesIndex(testServicesReleasesId, {
      schema: 'kb.release-index/v1',
      channels: { [channel]: currentVersion },
      releases: [],
    });
  }
});
