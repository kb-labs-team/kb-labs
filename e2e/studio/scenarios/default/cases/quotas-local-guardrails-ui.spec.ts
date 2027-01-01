import { test, expect, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const studio = (process.env.STUDIO_URL ?? gateway).replace(/\/+$/, '');
const enabled = process.env.KB_QUOTAS_LOCAL_JOURNEY === '1' || process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const isLocal = (process.env.KB_ACCESS_MODE ?? 'local') === 'local';

test.skip(!enabled || !isLocal, 'Enabled in local Quotas guardrails live journey (KB_QUOTAS_LOCAL_JOURNEY=1)');

async function settle(page: Page, ms = 600) {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(ms);
}

async function expectNoHorizontalOverflow(page: Page, context: string) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth, `Horizontal overflow on ${context}`).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

test('local Quotas & Limits empty and opt-in guardrail states across responsive viewports, Light/Dark, EN/RU, and Platform apps hidden @S-486.13', async ({ page }) => {
  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'tablet', width: 834, height: 1112 },
    { name: 'mobile', width: 390, height: 844 },
  ];

  // Verify Platform apps remains hidden from Administration sidebar in local mode (S-414.4)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${studio}/admin/platform/quotas`);
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: /Quotas & Limits|Квоты и лимиты/i })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Platform apps', exact: true })).toHaveCount(0);

  // Direct navigation to /admin/platform/apps must remain blocked/hidden in local mode
  await page.goto(`${studio}/admin/platform/apps`);
  await settle(page);
  await expect(page.getByRole('button', { name: /Register app|Зарегистрировать приложение/i })).toHaveCount(0);

  // Responsive overflow checks across Desktop (1440x900), Tablet (834x1112), Mobile (390x844)
  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(`${studio}/admin/platform/quotas`);
    await settle(page);
    await expectNoHorizontalOverflow(page, `local ${vp.name} /admin/platform/quotas`);
  }

  // Light/Dark theme and live EN <-> RU localization checks
  await page.setViewportSize({ width: 1440, height: 900 });
  try {
    await page.goto(`${studio}/settings`);
    await settle(page);
    await page.getByRole('radio', { name: 'Light', exact: true }).click();
    await settle(page, 250);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    await page.goto(`${studio}/admin/platform/quotas`);
    await settle(page);
    await expectNoHorizontalOverflow(page, 'local light /admin/platform/quotas');

    await page.goto(`${studio}/settings`);
    await settle(page);
    await page.getByRole('radio', { name: 'Dark', exact: true }).click();
    await settle(page, 250);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.goto(`${studio}/admin/platform/quotas`);
    await settle(page);
    await expectNoHorizontalOverflow(page, 'local dark /admin/platform/quotas');

    await page.goto(`${studio}/settings`);
    await settle(page);
    await page.getByRole('radio', { name: 'Русский' }).click();
    await settle(page, 300);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');

    await page.goto(`${studio}/admin/platform/quotas`);
    await settle(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Квоты и лимиты' })).toBeVisible();
    await expectNoHorizontalOverflow(page, 'local ru /admin/platform/quotas');
  } finally {
    await page.goto(`${studio}/settings`).catch(() => {});
    await page.getByRole('radio', { name: 'English' }).click().catch(() => {});
    await page.getByRole('radio', { name: 'Automatic', exact: true }).first().click().catch(() => {});
  }
});
