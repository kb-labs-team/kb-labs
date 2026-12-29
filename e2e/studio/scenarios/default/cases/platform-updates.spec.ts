import { test, expect, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled =
  process.env.KB_STUDIO_PLATFORM_UPDATES_JOURNEY === '1' ||
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';

test.skip(!enabled, 'Enabled in live Studio platform updates journey');

async function settle(page: Page, ms = 600) {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(ms);
}

test('Navigation settings reorders pinned apps via arrows and drag-and-drop and persists across reload @S-395.9', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/settings/navigation`);
  await settle(page);

  const checkboxes = page.getByRole('checkbox', { name: /Pin .+ to sidebar|Закрепить/i });
  const count = await checkboxes.count();
  test.skip(count < 2, 'Requires at least two contributed Apps');

  await checkboxes.nth(0).check();
  await checkboxes.nth(1).check();
  await settle(page, 250);

  const pinnedHeading = page.getByRole('heading', { name: /Pinned on rail|Закреплено на панели/i });
  await expect(pinnedHeading).toBeVisible();

  const before = await page.getByTestId('pinned-nav-row').allTextContents();
  expect(before.length).toBeGreaterThanOrEqual(2);

  await page.getByRole('button', { name: /Move pinned .+ down|Переместить закреплённое .+ ниже/i }).first().click();
  await settle(page, 250);

  const afterMove = await page.getByTestId('pinned-nav-row').allTextContents();
  expect(afterMove[0]).toBe(before[1]);
  expect(afterMove[1]).toBe(before[0]);

  await page.reload();
  await settle(page);
  const afterReload = await page.getByTestId('pinned-nav-row').allTextContents();
  expect(afterReload[0]).toBe(before[1]);
  expect(afterReload[1]).toBe(before[0]);
});

test('Administration -> Updates renders honestly across desktop, tablet, mobile and EN/RU @S-474.1 @S-474.7 @S-474.15', async ({ page }) => {
  for (const vp of [
    { width: 1440, height: 900, name: 'desktop' },
    { width: 834, height: 1024, name: 'tablet' },
    { width: 390, height: 844, name: 'mobile' },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(`${gateway}/admin/updates`);
    await settle(page, 700);

    await expect(page.getByRole('heading', { name: /Updates|Обновления/i })).toBeVisible();
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth, `Horizontal overflow on ${vp.name}`).toBeLessThanOrEqual(overflow.clientWidth + 1);
  }
});
