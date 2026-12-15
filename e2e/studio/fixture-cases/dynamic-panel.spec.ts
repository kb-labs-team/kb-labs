import { test, expect } from '@playwright/test';
import { marketplaceFixture } from '../fixtures/marketplace';

const gateway = (process.env.GATEWAY_URL ?? 'http://localhost:3020').replace(/\/+$/, '');

test('a failed panel leaves the page and manifest navigation usable @S-363.8', async ({ page }) => {
  await marketplaceFixture(page);
  await page.route('**/api/v1/projects/*/rest/studio/registry', route => route.fulfill({
    json: { ok: true, data: {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: new Date().toISOString(),
      plugins: [{
        pluginId: 'fixture', displayName: 'Fixture', remoteName: 'fixture',
        remoteEntryUrl: '/fixture-panel-remote.js',
        panel: { entry: './NavigationPanel' },
        pages: [{ id: 'fixture.page', title: 'Fixture page', route: '/p/fixture', entry: './Page' }],
        menus: [{ id: 'fixture.menu', label: 'Fixture page', target: 'fixture.page' }],
      }],
    } },
  }));
  await page.route('**/fixture-panel-remote.js', route => route.fulfill({
    contentType: 'application/javascript',
    body: `globalThis.fixture = {
      init: async () => {},
      get: async (name) => () => name === './Page'
        ? { default: () => 'Fixture page is usable' }
        : { invalid: true }
    };`,
  }));
  await page.goto(gateway + '/p/fixture');
  await expect(page.getByText('Fixture page is usable')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Fixture page' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry panel' })).toBeVisible();
});
