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

test('mobile shell renders top context bar, bottom bar, and no horizontal overflow @S-395.1', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, []);

  await page.goto(gateway);
  await expect(page.getByTestId('studio-mobile-topbar')).toBeVisible();
  await expect(page.getByTestId('studio-mobile-bottom-bar')).toBeVisible();
  await expect(page.getByRole('button', { name: /Active project/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Notifications/ })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('pinned apps appear in mobile bottom bar and apps sheet and survive reload @S-395.2', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, ['Alpha', 'Beta', 'Gamma'].map((name) => ({
    pluginId: name.toLowerCase(),
    displayName: name,
    remoteName: name.toLowerCase(),
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'work' },
    pages: [{ id: name.toLowerCase(), title: name, route: '/p/' + name.toLowerCase(), entry: './Page' }],
    menus: [{ id: name.toLowerCase(), label: name, target: name.toLowerCase() }],
  })));

  await page.goto(gateway + '/settings/navigation');
  await page.getByRole('checkbox', { name: 'Pin Alpha to sidebar' }).check();
  await page.getByRole('checkbox', { name: 'Pin Beta to sidebar' }).check();

  const bottomBar = page.getByTestId('studio-mobile-bottom-bar');
  await expect(bottomBar.getByRole('button', { name: 'Alpha', exact: true })).toBeVisible();
  await expect(bottomBar.getByRole('button', { name: 'Beta', exact: true })).toBeVisible();
  await expect(bottomBar.getByRole('button', { name: 'Gamma', exact: true })).toHaveCount(0);

  await bottomBar.getByRole('button', { name: 'Apps', exact: true }).click();
  const appsSheet = page.getByTestId('studio-apps-sheet');
  await expect(appsSheet.getByRole('menu', { name: 'Pinned apps' }).getByRole('menuitem', { name: 'Alpha', exact: true })).toBeVisible();
  await expect(appsSheet.getByRole('menu', { name: 'Pinned apps' }).getByRole('menuitem', { name: 'Beta', exact: true })).toBeVisible();

  await page.reload();
  await expect(bottomBar.getByRole('button', { name: 'Alpha', exact: true })).toBeVisible();
  await expect(bottomBar.getByRole('button', { name: 'Beta', exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('mobile contextual drawer opens plugin panel and auto-closes on navigation @S-395.3', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, [{
    pluginId: 'agents',
    displayName: 'Agents',
    remoteName: 'agentsFixture',
    remoteEntryUrl: '/agents-fixture-remote.js',
    navigation: { section: 'work' },
    panel: { entry: './NavigationPanel' },
    pages: [{
      id: 'agents.chat',
      title: 'Agents',
      route: '/p/agents',
      entry: './Page',
      queryKeys: ['session'],
    }],
    menus: [{ id: 'agents.menu', label: 'Agents', target: 'agents.chat' }],
  }]);

  await page.route('**/agents-fixture-remote.js', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `globalThis.agentsFixture = {
        init: async () => {},
        get: async (name) => () => name === './Page'
          ? { default: () => 'Agents workspace ready' }
          : { invalid: true }
      };`,
    }),
  );

  await page.goto(gateway + '/p/agents');
  await expect(page.getByText('Agents workspace ready')).toBeVisible();
  await expect(page.getByTestId('studio-context-trigger')).toBeVisible();
  await page.getByTestId('studio-context-trigger').click();
  await expect(page.getByTestId('studio-context-drawer-body')).toBeVisible();
  await page.getByTestId('studio-context-drawer-body').getByRole('menuitem', { name: 'Agents' }).click();
  await expect(page.getByTestId('studio-context-drawer-body')).toBeHidden();
  await expectNoHorizontalOverflow(page);
});

test('tablet docks 50px rail with overlay panel and desktop keeps expanded sidebar @S-395.4', async ({ page }) => {
  await marketplaceFixture(page);
  await mockStudioRegistry(page, []);

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto(gateway);
  await expect(page.getByTestId('studio-mobile-bottom-bar')).toHaveCount(0);
  await expect(page.getByTestId('studio-tablet-overlay-panel')).toHaveCount(0);
  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(page.getByTestId('studio-tablet-overlay-panel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('studio-tablet-overlay-panel')).toBeHidden();
  await expectNoHorizontalOverflow(page);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(gateway);
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible();
  await expect(page.getByTestId('studio-tablet-overlay-panel')).toHaveCount(0);
});

test('mobile search palette and app actions fit viewport without hover @S-395.5', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, [{
    pluginId: 'alpha',
    displayName: 'Alpha',
    remoteName: 'alpha',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'work' },
    pages: [{ id: 'alpha', title: 'Alpha', route: '/p/alpha', entry: './Page' }],
    menus: [{ id: 'alpha', label: 'Alpha', target: 'alpha' }],
  }]);

  await page.goto(gateway);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press('Escape');

  await page.getByTestId('studio-mobile-bottom-bar').getByRole('button', { name: 'Apps', exact: true }).click();
  const appsSheet = page.getByTestId('studio-apps-sheet');
  const moreBtn = appsSheet.getByRole('button', { name: 'More actions for Alpha' });
  await expect(moreBtn).toBeVisible();
  await moreBtn.click();
  const actionSheet = page.getByTestId('studio-action-sheet');
  await expect(actionSheet).toBeVisible();
  const pinItem = actionSheet.getByRole('menuitem', { name: 'Pin to sidebar' });
  await expect(pinItem).toBeVisible();
  await pinItem.click();
  await expect(appsSheet.getByRole('menu', { name: 'Pinned apps' }).getByRole('menuitem', { name: 'Alpha', exact: true })).toBeVisible();
  await expect(page.getByTestId('studio-mobile-bottom-bar').getByRole('button', { name: 'Alpha', exact: true })).toBeVisible();
});

test('mobile bottom sheet toggles half/full detents and drags down to dismiss @S-395.7', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, [{
    pluginId: 'alpha',
    displayName: 'Alpha',
    remoteName: 'alpha',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'work' },
    pages: [{ id: 'alpha', title: 'Alpha', route: '/p/alpha', entry: './Page' }],
    menus: [{ id: 'alpha', label: 'Alpha', target: 'alpha' }],
  }]);

  await page.goto(gateway);
  await page.getByTestId('studio-mobile-bottom-bar').getByRole('button', { name: 'Apps', exact: true }).click();
  const appsSheet = page.getByTestId('studio-apps-sheet');
  await expect(appsSheet).toBeVisible();

  const handle = page.getByTestId('ui-drawer-handle');
  await expect(handle).toHaveAttribute('data-sheet-detent', 'half');

  // Toggle half -> full via grab handle click
  await handle.click();
  await expect(handle).toHaveAttribute('data-sheet-detent', 'full');

  // Drag downward far enough to dismiss sheet
  const box = await handle.boundingBox();
  expect(box).toBeTruthy();
  const sx = box!.x + box!.width / 2;
  const sy = box!.y + box!.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx, sy + 420, { steps: 10 });
  await page.mouse.up();

  await expect(appsSheet).toBeHidden();
});

test('unified mobile hub switches Apps/Workspace and DnD reorders pinned apps persistently @S-395.8', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await marketplaceFixture(page);
  await mockStudioRegistry(page, ['Alpha', 'Beta'].map((name) => ({
    pluginId: name.toLowerCase(),
    displayName: name,
    remoteName: name.toLowerCase(),
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'work' },
    pages: [{ id: name.toLowerCase(), title: name, route: '/p/' + name.toLowerCase(), entry: './Page' }],
    menus: [{ id: name.toLowerCase(), label: name, target: name.toLowerCase() }],
  })));

  await page.goto(gateway + '/settings/navigation');
  await page.getByRole('checkbox', { name: 'Pin Alpha to sidebar' }).check();
  await page.getByRole('checkbox', { name: 'Pin Beta to sidebar' }).check();

  const bottomBar = page.getByTestId('studio-mobile-bottom-bar');
  await expect(bottomBar.getByRole('button', { name: 'Alpha', exact: true })).toBeVisible();
  await expect(bottomBar.getByRole('button', { name: 'Beta', exact: true })).toBeVisible();
  const getDockLabels = () => bottomBar.locator('button').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
  const beforeOrder = await getDockLabels();
  expect(beforeOrder.indexOf('Alpha')).toBeLessThan(beforeOrder.indexOf('Beta'));

  await bottomBar.getByRole('button', { name: 'Apps', exact: true }).click();
  const appsSheet = page.getByTestId('studio-apps-sheet');
  await expect(appsSheet).toBeVisible();

  // Switch between Workspace and Apps cleanly with zero overflow
  await appsSheet.locator('.ant-segmented-item', { hasText: 'Workspace' }).click();
  await expect(appsSheet.getByRole('menu', { name: 'Workspace sections' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await appsSheet.locator('.ant-segmented-item', { hasText: 'Apps' }).click();

  // Drag Beta's handle onto Alpha's tile to reorder
  const betaHandle = appsSheet.getByTestId('pin-drag-handle-plugin-beta');
  const alphaTile = appsSheet.locator('[data-pin-key="plugin-alpha"]');
  await expect(betaHandle).toBeVisible();
  await expect(alphaTile).toBeVisible();

  const hBox = await betaHandle.boundingBox();
  const aBox = await alphaTile.boundingBox();
  expect(hBox && aBox).toBeTruthy();
  await page.mouse.move(hBox!.x + hBox!.width / 2, hBox!.y + hBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(aBox!.x + aBox!.width / 2, aBox!.y + aBox!.height / 2, { steps: 10 });
  await page.mouse.up();

  await expect.poll(async () => {
    const labels = await getDockLabels();
    return labels.indexOf('Beta') < labels.indexOf('Alpha');
  }).toBe(true);

  await page.reload();
  await expect.poll(async () => {
    const labels = await getDockLabels();
    return labels.indexOf('Beta') < labels.indexOf('Alpha');
  }).toBe(true);
});

test('core studio sections render without horizontal overflow on mobile and tablet @S-395.6', async ({ page }) => {
  const routes = [
    '/',
    '/activity',
    '/projects',
    '/workflows',
    '/observability/logs',
    '/observability/prometheus-metrics',
    '/marketplace',
    '/settings',
    '/settings/navigation',
    '/admin',
    '/login',
  ];

  const viewports = [
    { name: 'mobile', width: 390, height: 844 },
    { name: 'tablet', width: 768, height: 1024 },
  ];

  await marketplaceFixture(page);
  await mockStudioRegistry(page, []);

  // Provide clean empty mocks for logs, metrics, activity, workflows so every route renders stably.
  await page.route('**/api/v1/projects/*/rest/logs**', (route) =>
    route.fulfill({ json: { ok: true, data: { logs: [], total: 0, hasMore: false } } }),
  );
  await page.route('**/api/v1/projects/*/rest/activity**', (route) =>
    route.fulfill({ json: { ok: true, data: { items: [], records: [], nextPageToken: undefined } } }),
  );
  await page.route('**/api/v1/projects/*/rest/workflows**', (route) =>
    route.fulfill({ json: { ok: true, data: { runs: [], workflows: [], jobs: [], total: 0 } } }),
  );

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const route of routes) {
      await page.goto(gateway + route, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(250);
      const result = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        bodyLen: document.body.innerText.trim().length,
      }));
      expect(result.bodyLen, `${vp.name} ${route} rendered empty body`).toBeGreaterThan(0);
      expect(
        result.scrollWidth,
        `${vp.name} ${route} overflowed horizontally (${result.scrollWidth} > ${result.innerWidth})`,
      ).toBeLessThanOrEqual(result.innerWidth);
    }
  }

  expect(pageErrors, `Uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([]);
});
