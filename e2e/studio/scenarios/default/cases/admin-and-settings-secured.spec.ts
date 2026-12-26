import { test, expect, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4230').replace(/\/+$/, '');
const enabled = process.env.KB_STUDIO_ADMIN_SECURED_JOURNEY === '1' || process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const ownerEmail =
  process.env.KB_SECURED_OWNER_EMAIL ??
  process.env.KB_STUDIO_ADMIN_EMAIL ??
  process.env.KB_JOURNEY_ADMIN_EMAIL ??
  process.env.ADMIN_EMAIL ??
  'admin@kb-labs.local';
const ownerPassword =
  process.env.KB_SECURED_OWNER_PASSWORD ??
  process.env.KB_STUDIO_ADMIN_PASSWORD ??
  process.env.KB_JOURNEY_ADMIN_PASSWORD ??
  process.env.ADMIN_PASSWORD ??
  '';
const devEmail =
  process.env.KB_SECURED_DEV_EMAIL ??
  process.env.KB_STUDIO_MEMBER_EMAIL ??
  process.env.KB_JOURNEY_MEMBER_EMAIL ??
  '';
const devPassword =
  process.env.KB_SECURED_DEV_PASSWORD ??
  process.env.KB_STUDIO_MEMBER_PASSWORD ??
  process.env.KB_JOURNEY_MEMBER_PASSWORD ??
  '';

test.skip(!enabled, 'Enabled in secured Studio admin/settings journey');
test.beforeAll(() => {
  expect(ownerPassword, 'Secured Studio admin/settings journey requires owner/admin password env var').toBeTruthy();
});

async function settle(page: Page, ms = 700) {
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

async function login(page: Page, email: string, password: string) {
  await page.goto(`${gateway}/login`);
  await settle(page);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 });
  await settle(page, 800);
}

function extractActivatePath(rawUrlOrPath: string): string {
  try {
    const u = new URL(rawUrlOrPath);
    return `${u.pathname}${u.search}`;
  } catch {
    return rawUrlOrPath.startsWith('/') ? rawUrlOrPath : `/${rawUrlOrPath}`;
  }
}

test('unauthenticated redirect, login error, and recover form @S-108.4', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${gateway}/admin/platform/overview`);
  await expect(page).toHaveURL(/\/login/);

  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[type="password"]').fill('WrongPassword!999');
  await page.locator('button[type="submit"]').click();
  await expect(page.getByRole('alert')).toBeVisible();

  await page.goto(`${gateway}/recover`);
  await settle(page);
  await expect(page.locator('input[type="password"], input[type="text"]').first()).toBeVisible();
});

test('secured Owner full CRUD lifecycle: sessions, Platform apps (7 caps + tooltip), API tokens, Invite->Activate->Reset->Toggle, and clean IDs @S-102.4 @S-106.7 @S-183.7', async ({ page, browser }) => {
  const ts = Date.now();
  const appName = `e2e-app-${ts}`;
  const tokenName = `e2e-sec-tok-${ts}`;
  const memberEmail = `e2e-member-${ts}@acme.test`;
  const memberPassword = 'E2eMember!2026';

  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, ownerEmail, ownerPassword);

  // Profile menu renders full readable labels (never single letters)
  await page.getByRole('button', { name: /Profile menu|Меню профиля/i }).click();
  const profileMenu = page.locator('[role="menu"]').filter({ has: page.locator('[data-menu-key="logout"]') });
  await expect(profileMenu).toBeVisible();
  for (const item of await profileMenu.locator('[role="menuitem"]').all()) {
    const text = (await item.textContent())?.trim() ?? '';
    expect(text.length, `Short menu item: "${text}"`).toBeGreaterThan(2);
    await expect
      .poll(async () => (await item.boundingBox())?.width ?? 0, {
        message: `Clipped menu item: "${text}"`,
        timeout: 3000,
      })
      .toBeGreaterThanOrEqual(120);
  }
  await page.keyboard.press('Escape');
  await expect(profileMenu).toBeHidden();

  // /account/sessions renders REAL active sessions (never blank)
  await page.goto(`${gateway}/account/sessions`);
  await settle(page);
  await expect(page.getByText(/Current|Текущая/i).first()).toBeVisible();

  // ── Platform apps full CRUD + 7-capability overflow tooltip + zero chip soup ──
  await page.goto(`${gateway}/admin/platform/apps`);
  await settle(page);
  await page.getByRole('button', { name: /Register app|Зарегистрировать приложение/i }).click();
  const appModal = page.getByRole('dialog');
  await expect(appModal).toBeVisible();
  await appModal.locator('#platform-app-name').fill(appName);
  const capCheckboxes = appModal.getByRole('checkbox');
  const capCount = await capCheckboxes.count();
  expect(capCount, 'Expected 7 platform capability checkboxes').toBeGreaterThanOrEqual(7);
  for (let i = 0; i < capCount; i++) {
    await capCheckboxes.nth(i).check();
  }
  await appModal.getByRole('button', { name: /Register app|Зарегистрировать приложение/i }).click();

  // One-time credential reveal
  await expect(page.getByText(/APP_ID=app_/)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/KB_APP_TOKEN=kbl_app_/)).toBeVisible();

  // No raw prj_* leaked
  const appsMainText = await page.locator('main').innerText();
  expect(appsMainText, 'Raw project ID leaked on /admin/platform/apps').not.toMatch(/\bprj_[a-f0-9]{10,}\b/);

  // Row renders clean 3-line typography (0 .ant-tag chips) and kit UITooltip on +4
  const appRow = page.locator('li').filter({ hasText: appName }).first();
  await expect(appRow).toBeVisible();
  expect(await appRow.locator('.ant-tag').count(), 'Platform app row should not render tag chip soup').toBe(0);
  const overflowTrigger = appRow.getByText(/^\+\d+$/).first();
  await expect(overflowTrigger).toBeVisible();
  expect(await overflowTrigger.getAttribute('title'), 'Overflow trigger must not use native title=').toBeNull();
  await overflowTrigger.hover();
  const appTooltip = page.locator('.ant-tooltip-inner:visible').first();
  await expect(appTooltip).toBeVisible();
  const tooltipBody = await appTooltip.innerText();
  expect(tooltipBody).toMatch(/LLM/i);
  expect(tooltipBody).toMatch(/Storage|Хранилище/i);
  expect(tooltipBody).toMatch(/Events|События/i);

  // Revoke platform app in place without reload
  await appRow.getByRole('button', { name: /Revoke|Отозвать/i }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Revoke|Отозвать/i }).click();
  await expect(appRow.getByText(/Revoked|Отозвано/i)).toBeVisible();

  // ── API tokens full CRUD + zero chip soup + no raw prj_* ──
  await page.goto(`${gateway}/account/tokens`);
  await settle(page);
  await page.getByLabel(/Token name|Название токена/i).fill(tokenName);
  await page.getByRole('button', { name: /Create token|Создать токен/i }).click();
  await expect(page.getByText(/kbl_pat_/).first()).toBeVisible({ timeout: 10_000 });
  expect(await page.locator('main').innerText(), 'Raw project ID leaked on /account/tokens').not.toMatch(/\bprj_[a-f0-9]{10,}\b/);

  const tokenRow = page.locator('li').filter({ hasText: tokenName }).first();
  await expect(tokenRow).toBeVisible();
  expect(await tokenRow.locator('.ant-tag').count(), 'API token row should not render tag chip soup').toBe(0);
  await tokenRow.getByRole('button', { name: /Revoke|Отозвать/i }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Revoke|Отозвать/i }).click();
  await expect(tokenRow.getByText(/Revoked|Отозвано/i)).toBeVisible();

  // ── People & Invites: Invite -> Activate -> Owner guard -> Reset link (201) -> Disable/Enable ──
  await page.goto(`${gateway}/admin/users`);
  await settle(page);
  await expect(page.getByRole('tab', { name: /Members|Участники/i })).toBeVisible();
  await expect(page.getByRole('tab', { name: /Invites|Приглашения/i })).toBeVisible();
  await expectNoHorizontalOverflow(page, '/admin/users');

  await page.getByRole('tab', { name: /Invites|Приглашения/i }).click();
  await settle(page);
  await page.getByRole('button', { name: /Invite member|Пригласить участника/i }).click();
  const inviteModal = page.getByRole('dialog');
  await expect(inviteModal).toBeVisible();
  await inviteModal.locator('#invite-email').fill(memberEmail);

  const inviteRespPromise = page.waitForResponse(
    (res) => res.url().includes('/auth/invites') && res.request().method() === 'POST',
  );
  await inviteModal.getByRole('button', { name: /^(Invite|Пригласить)$/i }).click();
  const inviteResp = await inviteRespPromise;
  expect(inviteResp.status(), 'POST /auth/invites should succeed').toBeLessThan(300);
  const inviteBody = (await inviteResp.json()) as {
    activationUrl?: string;
    data?: { activationUrl?: string };
  };
  const activationUrl = inviteBody.activationUrl ?? inviteBody.data?.activationUrl ?? '';
  expect(activationUrl, 'POST /auth/invites must return activationUrl').toContain('/activate/');

  // Activate invited member in a clean browser context
  const memberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const mp = await memberCtx.newPage();
    await mp.goto(`${gateway}${extractActivatePath(activationUrl)}`);
    await settle(mp);
    await expect(mp.getByText(/Minimum 8 characters|Минимум 8 символов/i)).toBeVisible();
    const pwdInputs = mp.locator('input[type="password"]');
    await pwdInputs.nth(0).fill(memberPassword);
    await pwdInputs.nth(1).fill(memberPassword);
    await mp.locator('button[type="submit"]').click();
    await expect(mp).not.toHaveURL(/\/activate/, { timeout: 10_000 });
  } finally {
    await memberCtx.close();
  }

  // Back on Members tab: check Owner guard + active member reset link (201) + Disable/Enable toggle
  await page.getByRole('tab', { name: /Members|Участники/i }).click();
  await settle(page, 900);

  const ownerRow = page.locator('tr', { hasText: ownerEmail }).first();
  await expect(ownerRow).toBeVisible();
  const ownerResetBtn = ownerRow.getByRole('button', { name: /Copy reset link|Копировать ссылку сброса/i });
  const ownerDisableBtn = ownerRow.getByRole('button', { name: /Disable|Отключить/i });
  await expect(ownerResetBtn).toBeDisabled();
  await expect(ownerDisableBtn).toBeDisabled();
  await ownerResetBtn.locator('..').hover();
  await expect(page.locator('.ant-tooltip-inner:visible').first()).toContainText(/Settings → Password|Настройки → Пароль/i);

  const memberRow = page.locator('tr', { hasText: memberEmail }).first();
  await expect(memberRow).toBeVisible({ timeout: 10_000 });
  const resetRespPromise = page.waitForResponse(
    (res) => res.url().includes('/password-reset-link') && res.request().method() === 'POST',
  );
  await memberRow.getByRole('button', { name: /Copy reset link|Копировать ссылку сброса/i }).click();
  const resetResp = await resetRespPromise;
  expect(resetResp.status(), 'Reset link for non-owner member should succeed with 201').toBe(201);
  await expect(page.locator('.ant-alert-error')).toHaveCount(0);

  // Disable -> Enable -> Disable (leave temporary test member disabled)
  await memberRow.getByRole('button', { name: /Disable|Отключить/i }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Disable|Отключить/i }).click();
  await expect(memberRow.getByText(/disabled|отключ[ёе]н/i)).toBeVisible();

  await memberRow.getByRole('button', { name: /Enable|Включить/i }).click();
  await expect(memberRow.getByText(/active|активен/i)).toBeVisible();

  await memberRow.getByRole('button', { name: /Disable|Отключить/i }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Disable|Отключить/i }).click();
  await expect(memberRow.getByText(/disabled|отключ[ёе]н/i)).toBeVisible();

  // /settings/access shows no 36-char raw UUIDs
  await page.goto(`${gateway}/settings/access`);
  await settle(page);
  expect(await page.locator('main').innerText()).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);

  // /account/connections loads cleanly
  await page.goto(`${gateway}/account/connections`);
  await settle(page);
  await expect(page.locator('main')).toBeVisible();
});

test('secured Russian locale, single-line member actions, tooltip, tablet, narrow header, mobile, and mobile modals @S-106.7 @S-183.7', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, ownerEmail, ownerPassword);

  await page.goto(`${gateway}/settings`);
  await settle(page);
  try {
    await page.getByRole('radio', { name: /Dark|Тёмная/i }).click().catch(() => {});
    await page.getByRole('radio', { name: /Русский/i }).click();
    await settle(page);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');

    // 1440x900 RU /admin/users: Owner reset link disabled + single-row buttons + UITooltip
    await page.goto(`${gateway}/admin/users`);
    await settle(page, 900);
    const ownerRow = page.locator('tr', { hasText: ownerEmail }).first();
    await expect(ownerRow).toBeVisible();
    const resetBtn = ownerRow.getByRole('button', { name: 'Копировать ссылку сброса' });
    const disableBtn = ownerRow.getByRole('button', { name: 'Отключить' });
    await expect(resetBtn).toBeDisabled();
    await expect(disableBtn).toBeDisabled();
    const resetBox = await resetBtn.boundingBox();
    const disableBox = await disableBtn.boundingBox();
    expect(resetBox && disableBox && Math.abs(resetBox.y - disableBox.y) < 4, 'RU member actions must stay on one single line').toBe(true);
    await resetBtn.locator('..').hover();
    await expect(page.locator('.ant-tooltip-inner:visible').first()).toContainText('Настройки → Пароль');

    // 520x900 UIPageHeader stacking on Platform apps
    await page.setViewportSize({ width: 520, height: 900 });
    await page.goto(`${gateway}/admin/platform/apps`);
    await settle(page);
    await expectNoHorizontalOverflow(page, 'narrow /admin/platform/apps');
    const appsHeading = await page.getByRole('heading', { level: 1 }).boundingBox();
    const appsCta = await page.getByRole('button', { name: /Зарегистрировать приложение|Register app/i }).boundingBox();
    expect(appsHeading?.width ?? 0, 'Platform apps heading should get full width at 520px').toBeGreaterThanOrEqual(340);
    expect(appsCta?.y ?? 0, 'Register app CTA should stack below heading at 520px').toBeGreaterThanOrEqual((appsHeading?.y ?? 0) + (appsHeading?.height ?? 0) - 2);

    // Tablet 834x1194 overflow checks
    await page.setViewportSize({ width: 834, height: 1194 });
    for (const route of ['/admin/users', '/admin/platform/apps', '/admin/roles']) {
      await page.goto(`${gateway}${route}`);
      await settle(page);
      await expectNoHorizontalOverflow(page, `tablet ${route}`);
    }

    // Mobile 390x844 overflow checks across Owner pages
    await page.setViewportSize({ width: 390, height: 844 });
    for (const route of [
      '/admin/platform/apps',
      '/admin/users',
      '/admin/users?tab=invites',
      '/account/tokens',
      '/account/sessions',
      '/settings/access',
      '/account/connections',
    ]) {
      await page.goto(`${gateway}${route}`);
      await settle(page);
      await expectNoHorizontalOverflow(page, `mobile ${route}`);
    }

    // Mobile modals fit 390x844 cleanly
    await page.goto(`${gateway}/admin/platform/apps`);
    await settle(page);
    await page.getByRole('button', { name: /Зарегистрировать приложение|Register app/i }).click();
    await page.waitForTimeout(300);
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectNoHorizontalOverflow(page, 'mobile /admin/platform/apps Register app modal');
    await page.keyboard.press('Escape');

    await page.goto(`${gateway}/admin/users?tab=invites`);
    await settle(page);
    await page.getByRole('button', { name: /Пригласить участника|Invite member/i }).click();
    await page.waitForTimeout(300);
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectNoHorizontalOverflow(page, 'mobile /admin/users Invite member modal');
    await page.keyboard.press('Escape');
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${gateway}/settings`);
    await settle(page);
    await page.getByRole('radio', { name: /Автоматически|Automatic/i }).last().click().catch(() => {});
  }
});

test('secured non-admin Developer gets zero 403 SSE spam, no dead role links, and actionable 403 @S-108.4', async ({ page, browser }) => {
  let effectiveDevEmail = devEmail;
  let effectiveDevPassword = devPassword;

  // Self-provision a temporary member when CI does not pass dev credentials.
  if (!effectiveDevEmail || !effectiveDevPassword) {
    const ts = Date.now();
    effectiveDevEmail = `e2e-rbac-dev-${ts}@acme.test`;
    effectiveDevPassword = 'E2eDevPassword!2026';
    const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const op = await ownerCtx.newPage();
      await login(op, ownerEmail, ownerPassword);
      await op.goto(`${gateway}/admin/users?tab=invites`);
      await settle(op);
      await op.getByRole('button', { name: /Invite member|Пригласить участника/i }).click();
      const modal = op.getByRole('dialog');
      await modal.locator('#invite-email').fill(effectiveDevEmail);
      const inviteRespPromise = op.waitForResponse(
        (res) => res.url().includes('/auth/invites') && res.request().method() === 'POST',
      );
      await modal.getByRole('button', { name: /^(Invite|Пригласить)$/i }).click();
      const body = (await (await inviteRespPromise).json()) as {
        activationUrl?: string;
        data?: { activationUrl?: string };
      };
      const activationUrl = body.activationUrl ?? body.data?.activationUrl ?? '';
      expect(activationUrl).toContain('/activate/');

      const actCtx = await browser.newContext();
      try {
        const ap = await actCtx.newPage();
        await ap.goto(`${gateway}${extractActivatePath(activationUrl)}`);
        await settle(ap);
        const pwdInputs = ap.locator('input[type="password"]');
        await pwdInputs.nth(0).fill(effectiveDevPassword);
        await pwdInputs.nth(1).fill(effectiveDevPassword);
        await ap.locator('button[type="submit"]').click();
        await expect(ap).not.toHaveURL(/\/activate/, { timeout: 10_000 });
      } finally {
        await actCtx.close();
      }
    } finally {
      await ownerCtx.close();
    }
  }

  const sse403s: string[] = [];
  const consoleErrors: string[] = [];
  page.on('response', (res) => {
    if (res.status() === 403 && res.url().includes('/logs/stream')) {
      sse403s.push(res.url());
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().includes('Notifications SSE')) {
      consoleErrors.push(msg.text());
    }
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, effectiveDevEmail, effectiveDevPassword);

  // Admin & Marketplace hidden
  await expect(page.getByRole('menuitem', { name: /Administration|Администрирование/i })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: /Marketplace|Маркетплейс/i })).toHaveCount(0);

  // /account/tokens hides dead "Manage roles" link
  await page.goto(`${gateway}/account/tokens`);
  await settle(page);
  await expect(page.getByRole('link', { name: /Manage roles|Управление ролями/i })).toHaveCount(0);

  // Direct /admin/users renders actionable 403 with Back to home CTA
  await page.goto(`${gateway}/admin/users`);
  await settle(page);
  await expect(page.getByTestId('forbidden-page')).toBeVisible();
  await expect(page.getByRole('link', { name: /Back to home|Вернуться на главную/i })).toBeVisible();

  await page.goto(`${gateway}/admin/platform/overview`);
  await settle(page);
  await expect(page.getByTestId('forbidden-page')).toBeVisible();

  expect(sse403s, 'Non-admin should not spam 403 /logs/stream SSE requests').toEqual([]);
  expect(consoleErrors, 'Non-admin should not log Notifications SSE errors').toEqual([]);
});
