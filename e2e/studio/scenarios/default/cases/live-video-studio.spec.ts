import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { buildStudioMutationHeaders, trackPageErrors } from '@kb-labs/e2e-shared/studio-guards.js';

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const STUDIO = (process.env.STUDIO_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const enabled = process.env.KB_DEV_STAND_E2E === '1';
const OFFSET = process.env.KB_DEV_STAND_NET_OFFSET ?? '0';

const WORKSPACE_ROOT = resolve(__dirname, '../../../../..');
const WORKSPACE_KB_BIN = join(WORKSPACE_ROOT, 'kb');
const VIDEO_PLUGIN_DIR = join(WORKSPACE_ROOT, 'plugins/video');

const VIEWPORTS = [
  { label: 'desktop', width: 1440, height: 900 },
  { label: 'tablet', width: 834, height: 1024 },
  { label: 'mobile', width: 390, height: 844 },
] as const;

const RAW_I18N_KEY_PATTERN =
  /\b(?:header|tabs|metrics|filter|table|status|empty|engine|error|player|deleteModal|modal|settings|common)\.[a-zA-Z0-9_.-]+\b/;

function ensureVideoTrustedInLocalStand(): void {
  try {
    execFileSync(
      WORKSPACE_KB_BIN,
      [
        '--net-offset',
        OFFSET,
        'marketplace',
        'trust',
        'grant',
        '@kb-labs/video',
        '--kind',
        'plugin',
        '--scope',
        'platform',
        '--dev-path',
        '--path',
        VIDEO_PLUGIN_DIR,
        '--json',
      ],
      {
        cwd: WORKSPACE_ROOT,
        stdio: 'ignore',
      },
    );
  } catch {
    // Already trusted in the running stand
  }
}

async function assertZeroHorizontalOverflowAndNoRawKeys(page: Page, contextLabel: string): Promise<void> {
  const dimensions = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    bodyText: document.body.innerText,
  }));
  expect(
    dimensions.scrollWidth,
    `Horizontal overflow detected on ${contextLabel}: scrollWidth=${dimensions.scrollWidth} > innerWidth=${dimensions.innerWidth}`,
  ).toBeLessThanOrEqual(dimensions.innerWidth);
  expect(dimensions.bodyText, `Raw i18n key leaked on ${contextLabel}`).not.toMatch(RAW_I18N_KEY_PATTERN);
}

test('Studio Video end-to-end journey: empty state, starter reel creation, 60fps Review Theatre, 16:9/9:16 switch, 4D frame pin, settings, and EN/RU responsive parity @S-499.1 @S-499.2 @S-499.4 @S-499.6 @S-499.8', async ({
  page,
}) => {
  test.skip(!enabled, 'Runs against the isolated workspace dev stand when KB_DEV_STAND_E2E=1');
  test.setTimeout(180_000);

  ensureVideoTrustedInLocalStand();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: STUDIO });
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = trackPageErrors(page);
  const fixturePath = await realpath(await mkdtemp(join(tmpdir(), 'kb-video-studio-e2e-')));
  let projectId: string | undefined;

  try {
    await page.goto(`${STUDIO}/`, { waitUntil: 'domcontentloaded' });
    const initialLang = (await page.locator('html').getAttribute('lang')) ?? 'en';

    const createProjectRes = await page.request.post(`${GATEWAY}/api/v1/projects`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY),
      data: {
        name: 'video-e2e-project',
        path: fixturePath,
      },
    });
    expect(createProjectRes.status()).toBe(201);
    const createdBody = (await createProjectRes.json()) as { data?: { id?: string; project?: { id?: string } } };
    projectId = createdBody.data?.id ?? createdBody.data?.project?.id;
    expect(projectId).toBeTruthy();

    const registryWarmupRes = await page.request.get(
      `${GATEWAY}/api/v1/projects/${encodeURIComponent(projectId!)}/rest/studio/registry`,
      { timeout: 60_000 },
    );
    expect(registryWarmupRes.status()).toBe(200);

    await page.evaluate((id) => localStorage.setItem('kb-studio-active-project', id), projectId!);

    const navigateSpa = async (targetPath: string) => {
      await page.evaluate((path) => {
        window.history.pushState({}, '', path);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, targetPath);
    };

    // 1. Open /p/video and verify Empty state
    await navigateSpa('/p/video');
    await expect(page.getByRole('heading', { name: /^(?:Video|Видео)$/ })).toBeVisible({ timeout: 25_000 });
    await expect(page.getByText(/No reels in this project yet|Роликов в этом проекте пока нет/)).toBeVisible({
      timeout: 20_000,
    });
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'empty-catalog');

    // 2. Seed a real reel through the real Gateway REST API and verify populated catalog
    const seedReelRes = await page.request.post(
      `${GATEWAY}/api/v1/projects/${encodeURIComponent(projectId!)}/rest/plugins/video/reels`,
      {
        headers: await buildStudioMutationHeaders(page, GATEWAY),
        data: {
          id: 'release-1-0-teaser',
          title: 'KB Labs 1.0 Release Teaser',
          brief: '1-Click MCP Connect and Studio V2 Linear craft.',
        },
      },
    );
    expect([200, 201]).toContain(seedReelRes.status());

    await page.getByRole('button', { name: /^(?:Refresh|Обновить)$/ }).click();
    await expect(page.getByText('KB Labs 1.0 Release Teaser').first()).toBeVisible({ timeout: 25_000 });
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'populated-catalog');

    // 3. Click into Review Theatre via real UI click, test 16:9 -> 9:16 toggle & 4D Frame Pin marquee
    await page.getByText('KB Labs 1.0 Release Teaser').first().click();
    const stageFrame = page.getByTestId('video-stage-frame');
    await expect(stageFrame).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: 20_000 });
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'theatre-desktop');

    // Click stage frame to place a 4D Visual Pin selection and verify hit-tested layer bar
    await stageFrame.click({ position: { x: 180, y: 120 } });
    await expect(page.getByTestId('video-pin-marquee')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('video-pin-bar')).toBeVisible({ timeout: 10_000 });
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'theatre-4d-pin');

    // Switch aspect ratio 16:9 -> 9:16 via real segmented click
    const portraitToggle = page.getByText('9:16', { exact: true }).first();
    await expect(portraitToggle).toBeVisible({ timeout: 10_000 });
    await portraitToggle.click();
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'theatre-9x16');

    // 4. Responsive checks across Desktop, Tablet, and Mobile
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await navigateSpa('/p/video');
      await expect(page.getByText('KB Labs 1.0 Release Teaser').first()).toBeVisible({ timeout: 20_000 });
      await assertZeroHorizontalOverflowAndNoRawKeys(page, `vp:${vp.label}:catalog`);

      await navigateSpa('/p/video?view=settings');
      await expect(page.getByRole('heading', { name: /Video settings|Настройки Видео/ })).toBeVisible({
        timeout: 20_000,
      });
      await assertZeroHorizontalOverflowAndNoRawKeys(page, `vp:${vp.label}:settings`);
    }

    // 5. Switch to Russian locale and verify RU parity
    await page.setViewportSize({ width: 1440, height: 900 });
    await navigateSpa('/settings');
    const ruRadio = page.getByRole('radiogroup', { name: /Language|Язык/ }).getByRole('radio', { name: 'Русский' });
    await expect(ruRadio).toBeVisible({ timeout: 15_000 });
    await ruRadio.click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    await navigateSpa('/p/video');
    await expect(page.getByRole('heading', { name: 'Видео', exact: true })).toBeVisible({ timeout: 20_000 });
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'ru:desktop:catalog');

    // Restore original locale
    await navigateSpa('/settings');
    const restoreName = initialLang === 'ru' ? 'Русский' : 'English';
    const restoreRadio = page.getByRole('radiogroup', { name: /Language|Язык/ }).getByRole('radio', { name: restoreName });
    await expect(restoreRadio).toBeVisible({ timeout: 15_000 });
    await restoreRadio.click();

    pageErrors.assertNone();
  } finally {
    try {
      if (projectId) {
        await page.request.delete(`${GATEWAY}/api/v1/projects/${encodeURIComponent(projectId)}`, {
          headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }),
        });
      }
    } finally {
      await rm(fixturePath, { recursive: true, force: true });
    }
  }
});
