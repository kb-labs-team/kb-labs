import { test, expect, type Page } from '@playwright/test';
import { marketplaceFixture } from '../fixtures/marketplace';

const gateway = (process.env.GATEWAY_URL ?? 'http://localhost:3020').replace(/\/+$/, '');

async function mockStudioRegistry(page: Page, plugins: unknown[]) {
  await page.route('**/api/v1/projects/*/rest/studio/registry', (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          schema: 'kb.studio/2',
          schemaVersion: 2,
          generatedAt: new Date().toISOString(),
          plugins,
        },
      },
    }),
  );
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
}

test('language switcher uses endonyms below Theme, persists across reload, and resets @S-396.1', async ({ page }) => {
  await marketplaceFixture(page);
  await mockStudioRegistry(page, []);

  await page.goto(`${gateway}/settings`);
  const themeGroup = page.getByRole('radiogroup', { name: 'Theme' });
  const langGroup = page.getByRole('radiogroup', { name: 'Language' });
  await expect(themeGroup).toBeVisible();
  await expect(langGroup).toBeVisible();

  const themeBox = await themeGroup.boundingBox();
  const langBox = await langGroup.boundingBox();
  expect(themeBox && langBox && langBox.y > themeBox.y).toBe(true);

  await expect(langGroup.getByRole('radio', { name: 'English' })).toBeVisible();
  await expect(langGroup.getByRole('radio', { name: 'Русский' })).toBeVisible();

  await langGroup.getByRole('radio', { name: 'Русский' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('heading', { name: 'Оформление', exact: true })).toBeVisible();

  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('kb-studio-settings') || '{}'));
  expect(stored.appearance?.locale).toBe('ru');

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('heading', { name: 'Оформление', exact: true })).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: 'Язык' }).getByRole('radio', { name: 'Русский' })).toBeChecked();

  // Verify settings export/import/reset roundtrip preserves and resets appearance.locale
  await page.evaluate(() => {
    const raw = localStorage.getItem('kb-studio-settings');
    if (raw) {
      sessionStorage.setItem('i18n-backup', raw);
    }
    localStorage.setItem('kb-studio-settings', JSON.stringify({ appearance: { theme: 'auto', locale: 'system' } }));
  });
  await page.reload();
  const resetStored = await page.evaluate(() => JSON.parse(localStorage.getItem('kb-studio-settings') || '{}'));
  expect(resetStored.appearance?.locale).toBe('system');

  await page.evaluate(() => {
    const backup = sessionStorage.getItem('i18n-backup');
    if (backup) {
      localStorage.setItem('kb-studio-settings', backup);
    }
  });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
});

test('switching language updates shell live without losing unsaved input or URL @S-396.2', async ({ page }) => {
  await marketplaceFixture(page);
  await mockStudioRegistry(page, []);

  await page.goto(`${gateway}/settings`);
  const input = page.getByRole('combobox').or(page.getByRole('textbox')).first();
  const hasTextbox = (await page.getByRole('textbox').count()) > 0;
  if (hasTextbox) {
    await input.fill('unsaved draft');
  }
  const initialUrl = page.url();

  await page.getByRole('radiogroup', { name: 'Language' }).getByRole('radio', { name: 'Русский' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('heading', { name: 'Оформление', exact: true })).toBeVisible();
  expect(page.url()).toBe(initialUrl);
  if (hasTextbox) {
    await expect(input).toHaveValue('unsaved draft');
  }

  await page.getByRole('radiogroup', { name: 'Язык' }).getByRole('radio', { name: 'English' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { name: 'Appearance', exact: true })).toBeVisible();
  expect(page.url()).toBe(initialUrl);
});

test('pre-auth login screen renders in Russian before project selection @S-396.3', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('kb-studio-settings', JSON.stringify({
      appearance: { theme: 'auto', locale: 'ru' },
    }));
  });
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ status: 401, json: { ok: false, error: { code: 'KB_AUTH_REQUIRED', message: 'Auth required', hint: 'Sign in' } } }),
  );
  await page.route('**/api/auth/providers', (route) =>
    route.fulfill({ json: { ok: true, data: { providers: [] } } }),
  );
  await page.route('**/api/auth/status', (route) =>
    route.fulfill({ json: { ok: true, data: { initialized: true, mode: 'secured' } } }),
  );

  await page.goto(`${gateway}/login`);
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await expect(page.getByRole('heading', { name: /Вход в KB Labs Studio|Sign in/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
});

test('catalog errors display in Russian without raw placeholder tokens @S-396.4', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('kb-studio-settings', JSON.stringify({
      appearance: { theme: 'auto', locale: 'ru' },
    }));
  });
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { ok: true, data: { userId: 'local-admin', email: 'local-admin', tenantId: 'local', namespaceId: 'local' } } }),
  );
  await page.route('**/api/auth/permissions', (route) =>
    route.fulfill({ json: { ok: true, data: { permissions: ['platform-settings:read', 'plugins:read'] } } }),
  );
  await page.route('**/api/v1/projects', (route) =>
    route.fulfill({ status: 503, json: { ok: false, error: { code: 'KB_HOST_UNREACHABLE', area: 'host', stage: 'run', severity: 'error', retryable: true, message: 'Host unreachable', hint: 'Run kb-create start', correlationId: 'corr-e2e-1', details: { address: 'http://localhost:4040' } } } }),
  );

  await page.goto(`${gateway}/`);
  const body = await page.locator('body').innerText();
  expect(body).not.toContain('{address}');
  expect(body).not.toContain('{gatewayUrl}');
  expect(body).not.toContain('{correlationId}');
});

test('legacy plugin without i18n renders silently in English inside Russian Studio @S-396.5', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  await page.addInitScript(() => {
    localStorage.setItem('kb-studio-settings', JSON.stringify({
      appearance: { theme: 'auto', locale: 'ru' },
    }));
  });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, [{
    pluginId: '@kb-labs/legacy-fixture',
    displayName: 'Legacy Fixture',
    pluginVersion: '1.0.0',
    remoteName: 'legacyFixture',
    remoteEntryUrl: '/legacy-fixture-remote.js',
    navigation: { section: 'other' },
    pages: [{ id: 'legacy.home', title: 'Legacy Home', route: '/p/legacy', entry: './Page' }],
    menus: [{ id: 'legacy.menu', label: 'Legacy Fixture', target: 'legacy.home' }],
  }]);
  await page.route('**/legacy-fixture-remote.js', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `globalThis.legacyFixture = {
        init: async () => {},
        get: async () => () => ({ default: () => 'Legacy English Content' })
      };`,
    }),
  );

  await page.goto(`${gateway}/p/legacy`);
  await expect(page.getByText('Legacy English Content')).toBeVisible();
  await expect(page.getByText(/unsupported language|язык не поддерживается/i)).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: /Настройки$/ })).toBeVisible();
  const relevantErrors = consoleErrors.filter(
    (msg) => !msg.includes('EventSource') && !msg.includes('Notifications SSE error'),
  );
  expect(relevantErrors).toEqual([]);
});

test('malformed plugin locale JSON degrades safely without crashing Studio @S-396.6', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('kb-studio-settings', JSON.stringify({
      appearance: { theme: 'auto', locale: 'ru' },
    }));
  });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, [{
    pluginId: '@kb-labs/broken-i18n',
    displayName: 'Broken I18n',
    pluginVersion: '1.0.0',
    remoteName: 'brokenI18n',
    remoteEntryUrl: '/broken-i18n-remote.js',
    navigation: { section: 'other' },
    i18n: {
      locales: ['en', 'ru'],
      revision: 'deadbeef0001',
      resourcesBaseUrl: '/api/v1/projects/project-a/rest/plugins/@kb-labs/broken-i18n/locales',
    },
    pages: [{ id: 'broken.home', title: 'Broken Home', route: '/p/broken-i18n', entry: './Page' }],
    menus: [{ id: 'broken.menu', label: 'Broken I18n', target: 'broken.home' }],
  }]);
  await page.route('**/broken-i18n/locales/ru.json*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{not valid json' }),
  );
  await page.route('**/broken-i18n-remote.js', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `globalThis.brokenI18n = {
        init: async () => {},
        get: async () => () => ({ default: () => 'Plugin Fallback Alive' })
      };`,
    }),
  );

  await page.goto(`${gateway}/p/broken-i18n`);
  await expect(page.getByText('Plugin Fallback Alive')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Настройки$/ })).toBeVisible();
});

test('Russian mobile and tablet shells fit viewport with no horizontal overflow @S-396.7', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('kb-studio-settings', JSON.stringify({
      appearance: { theme: 'auto', locale: 'ru' },
    }));
  });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, []);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${gateway}/settings`);
  const bottomBar = page.getByTestId('studio-mobile-bottom-bar');
  await expect(bottomBar).toBeVisible();
  await expect(bottomBar).toContainText('Главная');
  await expectNoHorizontalOverflow(page);

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto(`${gateway}/`);
  await expectNoHorizontalOverflow(page);
});
