import { test, expect, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_ADMIN_LOCAL_JOURNEY === '1' || process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const isLocal = (process.env.KB_ACCESS_MODE ?? 'local') === 'local';

test.skip(!enabled || !isLocal, 'Enabled in local Studio admin/settings journey');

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

test('local Admin & Settings IA, theme persistence, profile/Help menus, switcher scoping, and all admin pages @S-362.1 @S-362.2 @S-362.13 @S-362.14 @S-183.6', async ({ page }) => {
  const consoleErrors: string[] = [];
  const serverErrors: string[] = [];
  page.on('response', (res) => {
    if (res.status() === 403 || res.status() >= 500) {
      serverErrors.push(`${res.status()} ${res.url()}`);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // Full-page navigations close active EventSource streams, causing benign Chromium disconnect noise.
      if (!text.includes('Notifications SSE error: Error: Connection to log stream failed')) {
        consoleErrors.push(text);
      }
    }
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/settings`);
  await settle(page);

  // Settings sidebar matches new streamlined IA
  await expect(page.getByRole('heading', { name: /General|Общие/i })).toBeVisible();
  for (const label of ['General', 'Navigation', 'API tokens', 'Personal MCP servers']) {
    await expect(page.getByRole('menuitem', { name: label, exact: true })).toBeVisible();
  }
  // Legacy settings routes redirect cleanly to General
  for (const legacy of ['/settings/privacy', '/settings/experimental']) {
    await page.goto(`${gateway}${legacy}`);
    await settle(page);
    await expect(page).toHaveURL(/\/settings$/);
  }

  // Theme persistence across reload
  try {
    await page.getByRole('radio', { name: 'Light', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.reload();
    await settle(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  } finally {
    await page.getByRole('radio', { name: 'Automatic', exact: true }).first().click().catch(() => {});
  }

  // Profile menu renders full readable labels (never single-letter collapsed items)
  await page.getByRole('button', { name: /Profile menu|Меню профиля/i }).click();
  const profileMenu = page.locator('[role="menu"]').filter({ has: page.locator('[data-menu-key="settings"]') });
  await expect(profileMenu).toBeVisible();
  const items = await profileMenu.locator('[role="menuitem"]').all();
  expect(items.length).toBeGreaterThanOrEqual(2);
  for (const item of items) {
    const text = (await item.textContent())?.trim() ?? '';
    expect(text.length, `Profile menu label too short: "${text}"`).toBeGreaterThan(2);
    await expect
      .poll(async () => (await item.boundingBox())?.width ?? 0, {
        message: `Profile menu item too narrow: "${text}"`,
        timeout: 3000,
      })
      .toBeGreaterThanOrEqual(120);
  }
  await page.keyboard.press('Escape');
  await expect(profileMenu).toBeHidden();

  // Help dropdown opens reliably
  await page.getByRole('button', { name: /Help|Справка/i }).click();
  const helpMenu = page.getByRole('menu', { name: /Help|Справка/i });
  await expect(helpMenu.getByRole('menuitem', { name: /Keyboard shortcuts|Горячие клавиши/i })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(helpMenu).toBeHidden();

  // Administration hides Platform apps, People, Users, and Invites in local mode
  await page.goto(`${gateway}/admin/platform/overview`);
  await settle(page);
  for (const hiddenItem of ['Platform apps', 'People', 'Users', 'Invites']) {
    await expect(page.getByRole('menuitem', { name: hiddenItem, exact: true })).toHaveCount(0);
  }

  // Project switcher hidden on global pages
  for (const globalRoute of ['/admin/platform/overview', '/settings', '/admin/roles', '/account/tokens']) {
    await page.goto(`${gateway}${globalRoute}`);
    await settle(page);
    await expect(
      page.locator('[data-testid="studio-workspace-bar"]').getByRole('button', { name: /Active project|Активный проект/i }),
      `Project switcher should be hidden on global route ${globalRoute}`,
    ).toHaveCount(0);
  }

  // Project switcher IS visible on project-scoped MCP & Personal MCP pages
  for (const scopedRoute of ['/admin/platform/mcp', '/account/connections']) {
    await page.goto(`${gateway}${scopedRoute}`);
    await settle(page);
    await expect(
      page.locator('[data-testid="studio-workspace-bar"]').getByRole('button', { name: /Active project|Активный проект/i }),
      `Project switcher should be visible on scoped route ${scopedRoute}`,
    ).toBeVisible();
    await expectNoHorizontalOverflow(page, scopedRoute);
  }

  // All Admin & diagnostic pages load cleanly with their real heading, without horizontal overflow or server/console errors
  const adminRoutes: Array<[string, RegExp]> = [
    ['/admin/platform/overview', /Platform overview/i],
    ['/admin/platform/adapters', /^Adapters$/i],
    ['/admin/platform/mcp', /MCP/i],
    ['/admin/platform/nodes', /Execution|Nodes/i],
    ['/admin/roles', /Roles/i],
    ['/observability/state-broker', /State Broker/i],
    ['/admin/platform/configuration', /^Configuration$/i],
    ['/admin/api-routes', /API routes/i],
  ];
  for (const [route, heading] of adminRoutes) {
    await page.goto(`${gateway}${route}`);
    await settle(page);
    await expect(page.getByRole('heading', { level: 1, name: heading }), `Expected heading on ${route}`).toBeVisible();
    await expectNoHorizontalOverflow(page, route);
    if (route === '/admin/platform/overview') {
      const overviewText = await page.locator('main').innerText();
      expect(overviewText).not.toMatch(/\b0\s*(ms|мс)\b/);
    }
  }

  // Legacy System Events route is retired and redirects cleanly to Platform overview (S-362.2).
  await page.goto(`${gateway}/observability/system-events`);
  await settle(page);
  await expect(page).toHaveURL(/\/admin\/platform\/overview$/);
  await expect(page.getByRole('heading', { level: 1, name: /Platform overview/i })).toBeVisible();

  expect(serverErrors, `Unexpected 403/5xx responses: ${serverErrors.join('; ')}`).toEqual([]);
  expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('; ')}`).toEqual([]);
});

test('local full CRUD for custom Roles and clean API tokens without chip soup @S-183.6 @S-362.13', async ({ page }) => {
  const ts = Date.now();
  const roleSlug = `e2e-local-role-${ts}`;
  const roleTitle = `E2E Local Role ${ts}`;
  const updatedRoleTitle = `E2E Local Role Updated ${ts}`;
  const tokenName = `e2e-local-tok-${ts}`;

  await page.setViewportSize({ width: 1440, height: 900 });

  // Roles: built-in read-only, create -> edit -> delete custom role
  await page.goto(`${gateway}/admin/roles`);
  await settle(page);
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();

  await page.getByRole('button', { name: /New role/i }).click();
  await page.getByLabel('Role title').fill(roleTitle);
  await page.getByLabel('Role slug').fill(roleSlug);
  await page.getByRole('checkbox', { name: /projects:read/i }).check();
  await page.getByRole('button', { name: 'Create role', exact: true }).click();
  await expect(page.getByRole('button', { name: new RegExp(roleTitle) })).toBeVisible();

  await page.getByRole('button', { name: new RegExp(roleTitle) }).click();
  await page.getByLabel('Role title').fill(updatedRoleTitle);
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('button', { name: new RegExp(updatedRoleTitle) })).toBeVisible();

  await page.getByRole('button', { name: 'Delete role', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete role', exact: true }).click();
  await expect(page.getByRole('button', { name: new RegExp(updatedRoleTitle) })).toHaveCount(0);

  // API tokens: create -> verify clean 3-line typography (0 .ant-tag chips) -> revoke in place
  await page.goto(`${gateway}/account/tokens`);
  await settle(page);
  await page.getByLabel('Token name').fill(tokenName);
  await page.getByRole('button', { name: /Create token/i }).click();
  await expect(page.getByRole('region', { name: /New API token/i }).getByText(/kbl_pat_/)).toBeVisible();

  const tokenRow = page.locator('li').filter({ hasText: tokenName }).first();
  await expect(tokenRow).toBeVisible();
  expect(await tokenRow.locator('.ant-tag').count(), 'Token row should not render tag chip soup').toBe(0);

  await tokenRow.getByRole('button', { name: 'Revoke', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(tokenRow.getByText('Revoked', { exact: true })).toBeVisible();
});

test('local Russian i18n pluralization, labels, tablet, narrow header, mobile layout, and modals @S-397.14 @S-183.6', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/settings`);
  await settle(page);

  try {
    await page.getByRole('radio', { name: 'Русский' }).click();
    await settle(page);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    await page.reload();
    await settle(page);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');

    // Roles Russian pluralization & humanized permission labels
    await page.goto(`${gateway}/admin/roles`);
    await settle(page);
    const rolesText = await page.locator('main').innerText();
    expect(rolesText).not.toMatch(/\b\d*[234]\s+прав\b/);
    expect(rolesText).toContain('Просмотр Маркетплейса');
    expect(rolesText).toContain('Управление доверием Маркетплейса');
    expect(rolesText).not.toMatch(/(@kb-labs\/[\w-]+)\s*\1/);

    // Execution & Nodes localized default mode (no raw English fallback)
    await page.goto(`${gateway}/admin/platform/nodes`);
    await settle(page);
    const nodesText = await page.locator('main').innerText();
    expect(nodesText).not.toContain('Default (Prefer local)');
    if (nodesText.includes('Предпочтительно')) {
      expect(nodesText).toContain('По умолчанию');
    }

    // MCP Add Server modal uses localized Russian transport labels
    await page.goto(`${gateway}/admin/platform/mcp`);
    await settle(page);
    const addMcpBtn = page.getByRole('button', { name: /Добавить сервер|Add server/i });
    await expect(addMcpBtn).toBeVisible();
    await addMcpBtn.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const dialogText = await dialog.innerText();
    expect(dialogText).not.toContain('Stdio (local)');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // Tablet 834x1194 overflow checks
    await page.setViewportSize({ width: 834, height: 1194 });
    for (const route of ['/admin/roles', '/admin/platform/nodes', '/admin/platform/overview', '/settings']) {
      await page.goto(`${gateway}${route}`);
      await settle(page);
      await expectNoHorizontalOverflow(page, `tablet ${route}`);
    }

    // Narrow 520x900 UIPageHeader stacks CTA cleanly beneath full-width heading on Roles
    await page.setViewportSize({ width: 520, height: 900 });
    await page.goto(`${gateway}/admin/roles`);
    await settle(page);
    await expectNoHorizontalOverflow(page, 'narrow /admin/roles');
    const headingBox = await page.getByRole('heading', { level: 1 }).boundingBox();
    const newRoleBox = await page.getByRole('button', { name: /Новая роль|New role/i }).boundingBox();
    expect(headingBox?.width ?? 0, 'Heading should get full width at 520px').toBeGreaterThanOrEqual(340);
    expect(newRoleBox?.y ?? 0, 'CTA should stack below heading at 520px').toBeGreaterThanOrEqual((headingBox?.y ?? 0) + (headingBox?.height ?? 0) - 2);

    // Mobile 390x844 overflow checks across Admin & Settings pages
    await page.setViewportSize({ width: 390, height: 844 });
    for (const route of [
      '/admin/platform/overview',
      '/settings',
      '/settings/navigation',
      '/admin/platform/adapters',
      '/admin/platform/mcp',
      '/admin/platform/nodes',
      '/admin/roles',
      '/account/tokens',
      '/admin/api-routes',
      '/observability/system-events',
      '/observability/state-broker',
    ]) {
      await page.goto(`${gateway}${route}`);
      await settle(page);
      await expectNoHorizontalOverflow(page, `mobile ${route}`);
    }

    // Mobile create-role form check on /admin/roles at 390x844
    await page.goto(`${gateway}/admin/roles`);
    await settle(page);
    await page.getByRole('button', { name: /Новая роль|New role/i }).click();
    await expect(page.getByLabel(/Название роли|Role title/i)).toBeVisible();
    await expectNoHorizontalOverflow(page, 'mobile /admin/roles New role form');
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${gateway}/settings`);
    await settle(page);
    await page.getByRole('radio', { name: /Автоматически|Automatic/i }).last().click().catch(() => {});
  }
});

test('local unknown plugin route renders bounded 404 fallback with working shell navigation', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/p/nonexistent-journey-plugin-check`);
  await page.waitForLoadState('domcontentloaded');

  const notFoundTitle = page.getByRole('heading', { level: 1, name: /Page not found|Страница не найдена/i });
  await expect(notFoundTitle).toBeVisible();
  await expect(page.getByText('/p/nonexistent-journey-plugin-check')).toBeVisible();
  await expect(
    page.getByText(/Plugin route unavailable|Маршрут плагина недоступен/i),
  ).toBeVisible();
  await expect(
    page.getByText(/This plugin page is not registered|Эта страница плагина не зарегистрирована/i),
  ).toBeVisible();

  // Studio shell remains mounted and primary recovery CTA navigates cleanly.
  await expect(page.locator('[data-testid="studio-workspace-bar"]')).toBeVisible();
  const recoveryCta = page.getByRole('button', {
    name: /Install a plugin|Установить плагин|Go to Dashboard|Перейти на дашборд/i,
  });
  await expect(recoveryCta).toBeVisible();
  await recoveryCta.click();
  await expect(page).toHaveURL(/\/(marketplace)?$/);
  await expect(page.locator('main')).toBeVisible();

  expect(pageErrors, `Unexpected uncaught pageerrors on unknown plugin route: ${pageErrors.join('; ')}`).toEqual([]);
});
