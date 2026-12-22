import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://localhost:3040').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const local = (process.env.KB_ACCESS_MODE ?? 'local') === 'local';
const repoRoot = resolve(__dirname, '../../../../..');

test.skip(!enabled || !local, 'Enabled in the local fresh-host journey');

test('live Studio switches en/ru persistently and renders translated plugins @S-396.1 @S-396.2 @S-396.6', async ({ page }) => {
  await page.goto(`${gateway}/settings`);
  await page.getByRole('radiogroup', { name: /Language|Язык/ }).getByRole('radio', { name: 'Русский' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('heading', { name: 'Оформление', exact: true })).toBeVisible();

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('heading', { name: 'Оформление', exact: true })).toBeVisible();

  await page.goto(`${gateway}/p/agent`);
  await expect(page.getByText('Над чем работаем?')).toBeVisible({ timeout: 15_000 });

  await page.goto(`${gateway}/p/commit`);
  await expect(page.getByText('Генерация коммитов с помощью ИИ')).toBeVisible({ timeout: 15_000 });

  await page.goto(`${gateway}/settings`);
  await page.getByRole('radiogroup', { name: 'Язык' }).getByRole('radio', { name: 'Автоматически' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('live Studio Russian mobile shell has no horizontal overflow @S-396.7', async ({ page }) => {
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

test('CLI output remains English regardless of Studio locale @S-396.12', async () => {
  const cliBin = join(repoRoot, 'cli/bin/dist/bin.js');
  const versionRaw = execFileSync(process.execPath, [cliBin, 'version', '--json'], { encoding: 'utf8' });
  const versionJson = JSON.parse(versionRaw) as { ok?: boolean };
  expect(versionJson.ok).toBe(true);

  const helpOut = execFileSync(process.execPath, [cliBin, '--help'], { encoding: 'utf8' });
  expect(helpOut).toMatch(/Usage|Commands/i);
  expect(helpOut).not.toMatch(/[А-Яа-яЁё]/);
});

test('project-scoped .kb/i18n/plugins overlay overrides manifest and strips KB_* on live Host @S-396.13', async ({ request }) => {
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
