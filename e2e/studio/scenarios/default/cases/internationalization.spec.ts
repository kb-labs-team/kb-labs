import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from '@playwright/test';
import { runProcessSync } from '../../../kb-command';

const gateway = (process.env.GATEWAY_URL ?? 'http://localhost:3040').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const local = (process.env.KB_ACCESS_MODE ?? 'local') === 'local';
const repoRoot = resolve(__dirname, '../../../../..');

test.skip(!enabled || !local, 'Enabled in the local fresh-host journey');

test('live Studio switches en/ru persistently and renders translated plugins @S-397.1 @S-397.2 @S-397.6', async ({ page }) => {
  await page.goto(`${gateway}/settings`);
  await page.getByRole('radiogroup', { name: /Language|Язык/ }).getByRole('radio', { name: 'Русский' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('heading', { name: 'Общие', exact: true })).toBeVisible();

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('heading', { name: 'Общие', exact: true })).toBeVisible();

  await page.goto(`${gateway}/p/agent`);
  await expect(page.getByText('Над чем работаем?')).toBeVisible({ timeout: 15_000 });

  await page.goto(`${gateway}/p/commit`);
  await expect(page.getByText('Генерация коммитов с помощью ИИ')).toBeVisible({ timeout: 15_000 });

  await page.goto(`${gateway}/settings`);
  await page.getByRole('radiogroup', { name: 'Язык' }).getByRole('radio', { name: 'Автоматически' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('live Studio Russian mobile shell has no horizontal overflow @S-397.7', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${gateway}/settings`);
  await page.getByRole('radiogroup', { name: /Language|Язык/ }).getByRole('radio', { name: 'Русский' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');

  const bottomBar = page.getByTestId('studio-mobile-bottom-bar');
  await expect(bottomBar).toBeVisible();
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);

  await page.getByRole('radiogroup', { name: 'Язык' }).getByRole('radio', { name: 'Автоматически' }).click();
});

test('live Studio Russian locale renders zero raw i18n keys and translates primary navigation @S-397.2', async ({ page }) => {
  const RAW_I18N_KEY_RE = /\b(?:common|studio|navigation|settings|errors)\.[a-zA-Z0-9_.-]+\b/g;
  const CORE_PAGES = [
    { path: '/', label: 'Dashboard' },
    { path: '/projects', label: 'Projects' },
    { path: '/marketplace', label: 'Marketplace' },
    { path: '/p/workflows/runs', label: 'Workflows' },
    { path: '/settings', label: 'Settings' },
  ] as const;
  const EXPECTED_RU_NAV_LABELS = ['Дашборд', 'Проекты', 'Маркетплейс', 'Настройки'] as const;

  await page.goto(`${gateway}/settings`);
  await page.getByRole('radiogroup', { name: /Language|Язык/ }).getByRole('radio', { name: 'Русский' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');

  try {
    const rawKeyFindings: string[] = [];

    for (const entry of CORE_PAGES) {
      await page.goto(`${gateway}${entry.path}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
      await expect(page.locator('aside').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible({ timeout: 15_000 });

      const bodyText = await page.locator('body').innerText();
      const matches = [...new Set(bodyText.match(RAW_I18N_KEY_RE) ?? [])];
      if (matches.length > 0) {
        rawKeyFindings.push(`${entry.label} (${entry.path}): ${matches.join(', ')}`);
      }
    }

    await page.goto(`${gateway}/`, { waitUntil: 'domcontentloaded' });
    const sidebar = page.locator('aside').first();
    await expect(sidebar.getByRole('menuitem', { name: 'Дашборд', exact: true })).toBeVisible({ timeout: 15_000 });
    const navText = await sidebar.evaluate((aside) => {
      const labels = Array.from(aside.querySelectorAll('[role="menuitem"]'))
        .map((el) => el.getAttribute('aria-label')?.trim() || el.textContent?.trim() || '')
        .filter(Boolean);
      const panelText = aside.querySelector('section')?.textContent?.trim() || '';
      return [panelText, ...labels].join(' ');
    });
    for (const expectedRuLabel of EXPECTED_RU_NAV_LABELS) {
      expect(navText, `Expected translated Russian navigation label "${expectedRuLabel}" on /`).toContain(expectedRuLabel);
    }

    expect(rawKeyFindings, `Found raw i18n keys in Russian Studio:\n${rawKeyFindings.join('\n')}`).toEqual([]);
  } finally {
    await page.goto(`${gateway}/settings`);
    const ruRadioGroup = page.getByRole('radiogroup', { name: /Language|Язык/ });
    const autoRadio = ruRadioGroup.getByRole('radio', { name: /Автоматически|System/ });
    if (await autoRadio.isVisible()) {
      await autoRadio.click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    }
  }
});

test('CLI output remains English regardless of Studio locale @S-397.12', async () => {
  const localCliEntry = join(repoRoot, 'cli/bin/dist/bin.js');
  const useInstalledCli = Boolean(process.env.KB_JOURNEY_CLI_PATH?.trim()) || !existsSync(localCliEntry);
  const cmd = useInstalledCli ? (process.env.KB_JOURNEY_CLI_PATH?.trim() || 'kb') : process.execPath;
  const prefix = useInstalledCli ? [] : [localCliEntry];

  const versionRaw = runProcessSync(cmd, [...prefix, 'version', '--json']);
  const versionJson = JSON.parse(versionRaw) as { ok?: boolean };
  expect(versionJson.ok).toBe(true);

  const helpOut = runProcessSync(cmd, [...prefix, '--help']);
  expect(helpOut).toMatch(/Usage|Commands/i);
  expect(helpOut).not.toMatch(/[А-Яа-яЁё]/);
});

test('project-scoped .kb/i18n/plugins overlay overrides manifest and strips KB_* on live Host @S-397.13', async ({ request }) => {
  const projectsRes = await request.get(`${gateway}/api/v1/projects`);
  expect(projectsRes.ok()).toBe(true);
  const projectsBody = (await projectsRes.json()) as { data?: Array<{ id: string; path: string }> };
  const project = projectsBody.data?.[0];
  expect(project).toBeTruthy();

  const overrideDir = join(project!.path, '.kb', 'i18n', 'plugins', '@kb-labs/commit');
  const overrideFile = join(overrideDir, 'ru.json');
  mkdirSync(overrideDir, { recursive: true });
  writeFileSync(overrideFile, JSON.stringify({
    schema: 'kb.plugin-i18n/1',
    locale: 'ru',
    manifest: {
      display: { name: 'Тестовый оверлей коммитов' },
    },
    ui: {
      'overview.title': 'Мой Commit Overlay',
    },
    errors: {
      KB_AUTH_REQUIRED: { message: 'Hijack attempt' },
    },
  }));

  try {
    const bundleRes = await request.get(`${gateway}/api/v1/projects/${project!.id}/rest/studio/i18n/ru.json`);
    expect(bundleRes.ok()).toBe(true);
    const bundle = (await bundleRes.json()) as {
      data?: { plugins?: Record<string, { manifest?: { display?: { name?: string } } }> };
    };
    expect(bundle.data?.plugins?.['@kb-labs/commit']?.manifest?.display?.name).toBe('Тестовый оверлей коммитов');

    const dictRes = await request.get(`${gateway}/api/v1/projects/${project!.id}/rest/plugins/@kb-labs/commit/locales/ru.json`);
    expect(dictRes.ok()).toBe(true);
    const dict = (await dictRes.json()) as {
      data?: { ui?: Record<string, string>; errors?: Record<string, unknown> };
    };
    expect(dict.data?.ui?.['overview.title']).toBe('Мой Commit Overlay');
    expect(dict.data?.errors?.KB_AUTH_REQUIRED).toBeUndefined();
  } finally {
    rmSync(join(project!.path, '.kb', 'i18n'), { recursive: true, force: true });
  }
});
