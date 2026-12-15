import { test, expect } from '@playwright/test';
import { marketplaceFixture } from '../fixtures/marketplace';

const gateway = (process.env.GATEWAY_URL ?? 'http://localhost:3020').replace(/\/+$/, '');

test('plugin destinations follow permissions, navigation history and project availability @S-363.1 @S-363.2 @S-363.3 @S-363.4 @S-363.5 @S-363.6 @S-363.9', async ({ page }) => {
  await marketplaceFixture(page);
  await page.route('**/api/v1/projects/*/rest/studio/registry', route => {
    const projectA = new URL(route.request().url()).pathname.includes('/project-a/');
    return route.fulfill({ json: { ok: true, data: {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
      plugins: projectA ? [{
        pluginId: 'fixture', displayName: 'Fixture', remoteName: 'fixture',
        remoteEntryUrl: '/fixture-navigation-remote.js',
        panel: { entry: './MissingPanel', attentionEntry: './Attention' },
        pages: [
          { id: 'fixture.first', title: 'First', route: '/p/fixture/first', entry: './Page' },
          { id: 'fixture.second', title: 'Second', route: '/p/fixture/second', entry: './Page' },
          { id: 'fixture.secret', title: 'Restricted', route: '/p/fixture/secret', entry: './Secret', permissions: ['fixture:secret'] },
        ],
        menus: [
          { id: 'fixture.group', label: 'Fixture', target: 'fixture.first' },
          { id: 'fixture.first', parentId: 'fixture.group', label: 'First', target: 'fixture.first', order: 1 },
          { id: 'fixture.second', parentId: 'fixture.group', label: 'Second', target: 'fixture.second', order: 2 },
          { id: 'fixture.secret', parentId: 'fixture.group', label: 'Restricted', target: 'fixture.secret', order: 3 },
        ],
      }] : [],
    } } });
  });
  await page.route('**/fixture-navigation-remote.js', route => route.fulfill({
    contentType: 'application/javascript',
    body: `globalThis.fixture = { init: async () => {}, get: async name => () =>
      name === './Page' ? { default: () => 'Fixture page' } :
      name === './Secret' ? { default: () => 'Restricted remote loaded' } :
      name === './Attention' ? { subscribe: (_scope, publish) => {
        publish({ label: 'Fixture needs attention' }); return () => {};
      } } : { invalid: true } }; `,
  }));
  await page.goto(gateway);
  const rail = page.getByRole('menu', { name: 'Workspace' });
  await expect(rail.getByRole('menuitem', { name: 'Apps' })).toHaveAttribute('aria-description', 'Fixture needs attention');
  await page.getByRole('menu', { name: 'Administration and settings' }).getByRole('menuitem', { name: 'Settings' }).click();
  await page.getByRole('menuitem', { name: 'Navigation', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Pin Fixture to sidebar' }).check();
  await rail.getByRole('menuitem', { name: 'Fixture', exact: true }).click();
  await expect(page).toHaveURL(/\/p\/fixture\/first$/);
  await expect(page.getByRole('menuitem', { name: 'First', exact: true })).toHaveCount(1);
  await expect(page.getByRole('menuitem', { name: 'Restricted', exact: true })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Second', exact: true }).click();
  await expect(page).toHaveURL(/\/p\/fixture\/second$/);
  await rail.getByRole('menuitem', { name: 'Home' }).click();
  await rail.getByRole('menuitem', { name: 'Fixture', exact: true }).click();
  await expect(page).toHaveURL(/\/p\/fixture\/second$/);
  await page.reload();
  await expect(page.getByRole('menuitem', { name: 'Second', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('menuitem', { name: 'First', exact: true }).click();
  await page.goBack();
  await expect(page).toHaveURL(/\/p\/fixture\/second$/);
  await page.goForward();
  await expect(page).toHaveURL(/\/p\/fixture\/first$/);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(rail.getByRole('menuitem', { name: 'Fixture' })).toBeVisible();
  await rail.getByRole('menuitem', { name: 'Fixture' }).focus();
  await expect(page.getByRole('tooltip')).toContainText('Fixture');
  await rail.getByRole('menuitem', { name: 'Fixture' }).click();
  await page.goto(gateway + '/p/fixture/secret');
  await expect(page.getByText('403 — Forbidden')).toBeVisible();
  await expect(page.getByText('Restricted remote loaded')).toHaveCount(0);
  await page.getByRole('button', { name: /Project A/ }).click();
  await page.getByText('Project B', { exact: true }).click();
  await expect(rail.getByRole('menuitem', { name: 'Fixture', exact: true })).toHaveCount(0);
});

test('failed remote page can be retried while the shell remains usable @S-363.7', async ({ page }) => {
  await marketplaceFixture(page);
  await page.route('**/api/v1/projects/*/rest/studio/registry', route => route.fulfill({
    json: { ok: true, data: {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
      plugins: [{ pluginId: 'retry-fixture', remoteName: 'retryFixture', remoteEntryUrl: '/retry-fixture.js',
        pages: [{ id: 'retry.page', title: 'Retry fixture', route: '/p/retry-fixture', entry: './Page' }],
        menus: [{ id: 'retry.menu', label: 'Retry fixture', target: 'retry.page' }],
      }],
    } },
  }));
  await page.route('**/retry-fixture.js', route => route.fulfill({
    contentType: 'application/javascript',
    body: `globalThis.retryFixture = { init: async () => {}, get: async () => {
      if (!globalThis.retryFixtureReady) throw new Error('Fixture unavailable');
      return () => ({ default: () => 'Recovered fixture page' });
    } }; `,
  }));
  await page.goto(gateway + '/p/retry-fixture');
  await expect(page.getByText('Plugin unavailable')).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('menuitem', { name: 'Home' })).toBeVisible();
  await page.evaluate(() => { (globalThis as typeof globalThis & { retryFixtureReady?: boolean }).retryFixtureReady = true; });
  await page.getByRole('button', { name: /Retry/ }).last().click();
  await expect(page.getByText('Recovered fixture page')).toBeVisible();
});
