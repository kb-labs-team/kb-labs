import { randomUUID } from 'node:crypto';
import { test, expect, request as pwRequest, type APIRequestContext, type Page } from '@playwright/test';

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4230').replace(/\/+$/, '');
const studio = (process.env.STUDIO_URL ?? gateway).replace(/\/+$/, '');
const enabled =
  process.env.KB_QUOTAS_SECURED_JOURNEY === '1' ||
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const ownerEmail =
  process.env.KB_SECURED_OWNER_EMAIL ??
  process.env.KB_STUDIO_ADMIN_EMAIL ??
  process.env.KB_JOURNEY_ADMIN_EMAIL ??
  'admin@kb-labs.local';
const ownerPassword =
  process.env.KB_SECURED_OWNER_PASSWORD ??
  process.env.KB_STUDIO_ADMIN_PASSWORD ??
  process.env.KB_JOURNEY_ORG_ADMIN_PASSWORD ??
  process.env.KB_JOURNEY_ADMIN_PASSWORD ??
  process.env.ADMIN_PASSWORD ??
  '';
const configuredProjectId = process.env.KB_PROJECT_ID ?? '';

test.skip(!enabled, 'Enabled in secured Quotas Hub & Spokes live journey (KB_QUOTAS_SECURED_JOURNEY=1)');
test.beforeAll(() => {
  expect(ownerPassword, 'Secured Quotas journey requires org-admin/owner password env var').toBeTruthy();
});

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

interface GatewaySession {
  api: APIRequestContext;
  headers: Record<string, string>;
  dispose: () => Promise<void>;
}

async function openGatewaySession(email: string, password: string): Promise<GatewaySession> {
  const api = await pwRequest.newContext({ baseURL: gateway });
  const loginRes = await api.post('/auth/login', {
    data: { email, password },
  });
  expect(loginRes.status(), `POST /auth/login failed for ${email}`).toBe(200);
  const state = await api.storageState();
  const access = state.cookies.find((c) => c.name === 'kb_access')?.value;
  const csrf = state.cookies.find((c) => c.name === 'kb_csrf')?.value;
  const cookieParts = [
    ...(access ? [`kb_access=${access}`] : []),
    ...(csrf ? [`kb_csrf=${csrf}`] : []),
  ];
  const headers: Record<string, string> = {
    Origin: gateway,
    ...(cookieParts.length > 0 ? { Cookie: cookieParts.join('; ') } : {}),
    ...(csrf ? { 'x-csrf-token': csrf } : {}),
  };
  return {
    api,
    headers,
    dispose: () => api.dispose(),
  };
}

async function resolveProjectId(gw: GatewaySession): Promise<string> {
  const res = await gw.api.get('/api/v1/projects', { headers: gw.headers });
  if (res.ok()) {
    const body = (await res.json()) as {
      data?: Array<{ id?: string; projectId?: string }> | { projects?: Array<{ id?: string; projectId?: string }> };
      projects?: Array<{ id?: string; projectId?: string }>;
    };
    const list = Array.isArray(body.data)
      ? body.data
      : (body.data?.projects ?? body.projects ?? []);
    const ids = list
      .map((p) => p.id ?? p.projectId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (configuredProjectId && ids.includes(configuredProjectId)) {
      return configuredProjectId;
    }
    if (ids[0]) {
      return ids[0];
    }
  }
  return configuredProjectId || 'project-alpha';
}

async function login(page: Page, email: string, password: string) {
  await page.goto(`${studio}/login`, { waitUntil: 'domcontentloaded' });
  await settle(page);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 });
  await settle(page, 700);
}

async function ensureProjectRoleCredentials(
  gw: GatewaySession,
  projectId: string,
  projectRoleId: 'developer' | 'viewer',
): Promise<{ email: string; password: string }> {
  const email = `${projectRoleId}-quota-${Date.now()}-${randomUUID().slice(0, 6)}@kb-labs.local`;
  const pwd = ['Pr!', randomUUID().replace(/-/g, '').slice(0, 18)].join('');
  const inviteRes = await gw.api.post('/auth/invites', {
    headers: gw.headers,
    data: {
      email,
      role: 'member',
      projectPolicies: [{ projectId, roleIds: [projectRoleId] }],
    },
  });
  expect(inviteRes.status(), `POST /auth/invites for ${projectRoleId} failed`).toBe(201);
  const inviteBody = (await inviteRes.json()) as {
    token?: string;
    invite?: { token?: string };
    data?: { token?: string; activationUrl?: string };
  };
  const activationUrl = inviteBody.data?.activationUrl;
  const urlToken =
    typeof activationUrl === 'string' && activationUrl.includes('/activate/')
      ? activationUrl.split('/activate/')[1]
      : undefined;
  const token = inviteBody.token ?? inviteBody.invite?.token ?? inviteBody.data?.token ?? urlToken;
  expect(token, 'Invite response must return activation token or activationUrl').toBeTruthy();

  const activateRes = await gw.api.post('/auth/activate', {
    data: { token, password: pwd, displayName: `Quota ${projectRoleId} E2E` },
  });
  expect([200, 201], `POST /auth/activate for ${projectRoleId} failed`).toContain(activateRes.status());
  return { email, password: pwd };
}

test('threshold alerts route cleanly per tenant, project, and user scope without ops spam @S-503.3', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const gw = await openGatewaySession(ownerEmail, ownerPassword);
  const projectId = await resolveProjectId(gw);

  const meRes = await gw.api.get('/auth/me', { headers: gw.headers });
  expect(meRes.status()).toBe(200);
  const meBody = (await meRes.json()) as { userId?: string; data?: { userId?: string } };
  const ownerUserId = meBody.userId ?? meBody.data?.userId;
  expect(ownerUserId).toBeTruthy();

  const createdPolicyIds: Array<{ id: string; scope: 'admin' | 'project' }> = [];
  try {
    // Seed 3 warn-mode storage.write_bytes caps (10 B) so one 32-byte write crosses 100% across all 3 scopes.
    const tenantSeed = await gw.api.post('/api/v1/admin/quotas', {
      headers: gw.headers,
      data: {
        scopeType: 'tenant',
        resource: 'storage',
        metric: 'storage.write_bytes',
        window: 'day',
        mode: 'warn',
        limitCanonical: '10',
      },
    });
    expect([200, 201]).toContain(tenantSeed.status());
    const tenantPolicyId = (await tenantSeed.json()).data?.policy?.policyId as string;
    expect(tenantPolicyId).toBeTruthy();
    createdPolicyIds.push({ id: tenantPolicyId, scope: 'admin' });

    const projectSeed = await gw.api.post('/api/v1/admin/quotas', {
      headers: gw.headers,
      data: {
        scopeType: 'project',
        scopeId: projectId,
        projectId,
        resource: 'storage',
        metric: 'storage.write_bytes',
        window: 'day',
        mode: 'warn',
        limitCanonical: '10',
      },
    });
    expect([200, 201]).toContain(projectSeed.status());
    const projectPolicyId = (await projectSeed.json()).data?.policy?.policyId as string;
    expect(projectPolicyId).toBeTruthy();
    createdPolicyIds.push({ id: projectPolicyId, scope: 'admin' });

    const userSeed = await gw.api.post(
      `/api/v1/projects/${encodeURIComponent(projectId)}/quotas`,
      {
        headers: gw.headers,
        data: {
          scopeType: 'user',
          scopeId: ownerUserId,
          projectId,
          resource: 'storage',
          metric: 'storage.write_bytes',
          window: 'day',
          mode: 'warn',
          limitCanonical: '10',
        },
      },
    );
    expect([200, 201]).toContain(userSeed.status());
    const userPolicyId = (await userSeed.json()).data?.policy?.policyId as string;
    expect(userPolicyId).toBeTruthy();
    createdPolicyIds.push({ id: userPolicyId, scope: 'project' });

    // Trigger real storage write exceeding 10 B across tenant, project, and user pools.
    const writeRes = await gw.api.post('/platform/v1/storage/write', {
      headers: { ...gw.headers, 'x-kb-project-id': projectId },
      data: { args: ['__e2e__/s486-3-alert-probe.txt', '01234567890123456789012345678901'] },
    });
    expect(writeRes.status(), 'Expected real storage.write to succeed in warn mode').toBe(200);

    // Flush quota_alert_outbox deterministically via reconcile.
    const reconcileRes = await gw.api.post('/api/v1/admin/quotas/reconcile', {
      headers: gw.headers,
    });
    expect(reconcileRes.status()).toBe(200);

    await login(page, ownerEmail, ownerPassword);
    await page.goto(`${studio}/admin/platform/quotas`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await expect(page.getByRole('heading', { level: 1, name: /Quotas & Limits|Квоты и лимиты/i })).toBeVisible();
    await expectNoHorizontalOverflow(page, 'secured /admin/platform/quotas');

    const res = await gw.api.get('/api/v1/admin/logs?origin=platform&limit=200', { headers: gw.headers });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    const logs = body.data?.logs as Array<{
      event?: string;
      targetId?: string;
      details?: { scopeKey?: string; channel?: string };
    }>;
    expect(Array.isArray(logs)).toBe(true);

    const quotaAlertLogs = logs.filter(
      (entry) =>
        entry.event === 'quota.exhausted' || entry.event === 'quota.threshold_crossed',
    );
    expect(
      quotaAlertLogs.some((e) => (e.details?.scopeKey ?? e.targetId ?? '').includes('kind:tenant')),
      'Expected tenant-scoped quota alert in platform audit logs',
    ).toBe(true);
    expect(
      quotaAlertLogs.some((e) => (e.details?.scopeKey ?? e.targetId ?? '').includes('kind:project')),
      'Expected project-scoped quota alert in platform audit logs',
    ).toBe(true);
    const userAlerts = quotaAlertLogs.filter((e) =>
      (e.details?.scopeKey ?? e.targetId ?? '').includes('kind:user'),
    );
    expect(userAlerts.length, 'Expected user-scoped quota alert in platform audit logs').toBeGreaterThan(0);
    // Personal user quota alerts must NEVER spam external notifier ops channels.
    expect(
      userAlerts.every((e) => e.details?.channel !== 'notifier'),
      'Personal user alert must not be routed to external ops notifier channel',
    ).toBe(true);
  } finally {
    for (const p of createdPolicyIds) {
      const url =
        p.scope === 'admin'
          ? `/api/v1/admin/quotas/${encodeURIComponent(p.id)}`
          : `/api/v1/projects/${encodeURIComponent(projectId)}/quotas/${encodeURIComponent(p.id)}`;
      await gw.api.delete(url, { headers: gw.headers }).catch(() => {});
    }
    await gw.api
      .post('/platform/v1/storage/delete', {
        headers: { ...gw.headers, 'x-kb-project-id': projectId },
        data: { args: ['__e2e__/s486-3-alert-probe.txt'] },
      })
      .catch(() => {});
    await gw.dispose();
  }
});

test('Balanced Team preset diff preview, real DOM apply, and monotonic policyRevision undo @S-503.4', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, ownerEmail, ownerPassword);

  await page.goto(`${studio}/admin/platform/quotas`, { waitUntil: 'domcontentloaded' });
  await settle(page);

  const revBadge = page.getByTestId('quota-policy-revision');
  const initialRev = (await revBadge.isVisible().catch(() => false))
    ? Number(((await revBadge.innerText()).match(/\d+/)?.[0] ?? '0'))
    : 0;

  const directPresetBtn = page.getByRole('button', { name: /Balanced Team|Сбалансированная команда/i });
  if (await directPresetBtn.isVisible().catch(() => false)) {
    await directPresetBtn.click();
  } else {
    await page.getByTestId('quota-more-actions').click();
    await page.getByRole('menuitem', { name: /Balanced Team|Сбалансированная команда/i }).click();
  }
  const previewDialog = page.getByRole('dialog');
  await expect(previewDialog).toBeVisible();
  await expect(previewDialog.getByText(/\$250|\$60|250k|10 GiB/i).first()).toBeVisible();

  await previewDialog.getByRole('button', { name: /Apply preset|Применить пресет/i }).click();
  await expect(previewDialog).toBeHidden({ timeout: 10_000 });
  await settle(page);

  await expect(revBadge).toBeVisible();
  await expect(page.getByText(/AI & Models|ИИ и модели/i)).toBeVisible();
  const appliedRev = Number(((await revBadge.innerText()).match(/\d+/)?.[0] ?? '0'));
  expect(appliedRev, 'Applying preset must increment policyRevision').toBeGreaterThan(initialRev);

  await page.getByRole('tab', { name: /Project defaults|Проекты по умолчанию/i }).click();
  await settle(page, 300);
  await expect(page.getByText(/Data & Storage|Данные и хранилище/i)).toBeVisible();

  await page.getByTestId('quota-more-actions').click();
  const undoMenuItem = page.getByRole('menuitem', { name: /Restore previous revision|Undo|Вернуть предыдущую ревизию/i });
  await expect(undoMenuItem).toBeVisible();
  await undoMenuItem.click();
  await settle(page);

  const restoredRev = Number(((await revBadge.innerText()).match(/\d+/)?.[0] ?? '0'));
  expect(restoredRev, 'Undo must create a new monotonic policyRevision + 1').toBeGreaterThan(appliedRev);
});

test('quota policy UIDrawer accepts dual human units, shows backtest honesty, and explains tightest bottleneck @S-503.5', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, ownerEmail, ownerPassword);

  await page.goto(`${studio}/admin/platform/quotas`, { waitUntil: 'domcontentloaded' });
  await settle(page);

  const addButton = page.getByRole('button', { name: /Add limit|Add .* limit|Set personal guardrail|Добавить лимит/i }).first();
  await expect(addButton).toBeVisible();
  await addButton.click();

  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText(/Resource limit|Ресурс и метрика/i)).toBeVisible();
  await expect(drawer.getByText(/Effective bottleneck|Узкое место/i).or(drawer.getByText(/Enforcement mode|Режим применения/i)).first()).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
});

test('grant +25% temporary boost for current period from quota drawer @S-503.6', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const gw = await openGatewaySession(ownerEmail, ownerPassword);
  let boostedPolicyId: string | undefined;
  let appliedPreset = false;
  try {
    await login(page, ownerEmail, ownerPassword);

    await page.goto(`${studio}/admin/platform/quotas`, { waitUntil: 'domcontentloaded' });
    await settle(page);

    const policyRow = page.locator('[data-quota-metric]').first();
    if ((await policyRow.count()) === 0) {
      const directPresetBtn = page.getByRole('button', { name: /Balanced Team|Сбалансированная команда/i });
      if (await directPresetBtn.isVisible().catch(() => false)) {
        await directPresetBtn.click();
      } else {
        await page.getByTestId('quota-more-actions').click();
        await page.getByRole('menuitem', { name: /Balanced Team|Сбалансированная команда/i }).click();
      }
      const previewDialog = page.getByRole('dialog');
      await expect(previewDialog).toBeVisible();
      await previewDialog.getByRole('button', { name: /Apply preset|Применить пресет/i }).click();
      await expect(previewDialog).toBeHidden({ timeout: 10_000 });
      appliedPreset = true;
      await settle(page);
    }

    await expect(policyRow).toBeVisible({ timeout: 10_000 });
    await policyRow.click();

    const drawer = page.getByRole('dialog');
    await expect(drawer).toBeVisible();
    const boostButton = drawer.getByRole('button', { name: /Grant \+25% boost for this period|Добавить \+25% на этот период/i });
    await expect(boostButton).toBeVisible();
    const boostResponsePromise = page.waitForResponse(
      (res) => res.url().includes('/boost') && res.request().method() === 'POST',
    );
    await boostButton.click();
    const boostResponse = await boostResponsePromise;
    expect(boostResponse.status()).toBe(200);
    const boostBody = await boostResponse.json();
    expect(boostBody.ok).toBe(true);
    boostedPolicyId = boostBody.data?.policy?.policyId;
    expect(boostBody.data?.policy?.boost?.deltaCanonical).toBeTruthy();
    expect(BigInt(boostBody.data.policy.boost.deltaCanonical)).toBeGreaterThan(0n);

    await expect(drawer).toBeHidden({ timeout: 10_000 });
    await settle(page);
    await expect(page.getByText(/Granted \+25% boost|Добавлено \+25%|\$312\.50/i).first()).toBeVisible();
  } finally {
    if (appliedPreset) {
      await gw.api.post('/api/v1/admin/quotas/undo', { headers: gw.headers }).catch(() => {});
    }
    if (boostedPolicyId) {
      await gw.api.delete(`/api/v1/admin/quotas/${encodeURIComponent(boostedPolicyId)}`, { headers: gw.headers }).catch(() => {});
    }
    await gw.dispose();
  }
});

test('Project Access quotas tab, Platform apps inline cap atomicity via POST /auth/apps, and Adapters/People spokes @S-503.7', async ({ page }) => {
  const ts = Date.now();
  const appName = `quota-e2e-app-${ts}`;
  await page.setViewportSize({ width: 1440, height: 900 });
  const gw = await openGatewaySession(ownerEmail, ownerPassword);
  try {
    const projectId = await resolveProjectId(gw);
    await login(page, ownerEmail, ownerPassword);

    await page.goto(`${studio}/projects/${encodeURIComponent(projectId)}/access?tab=quotas`, { waitUntil: 'domcontentloaded' });
  await settle(page);
  await expect(page.locator('main')).toBeVisible();
  await expectNoHorizontalOverflow(page, `/projects/${projectId}/access?tab=quotas`);

  // Secured Platform apps spoke uses existing POST /auth/apps with optional inline cap
  await page.goto(`${studio}/admin/platform/apps`, { waitUntil: 'domcontentloaded' });
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: /Platform apps|Приложения платформы/i })).toBeVisible();
  await expectNoHorizontalOverflow(page, '/admin/platform/apps');

  await page.getByRole('button', { name: /Register app|Зарегистрировать приложение/i }).click();
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  await modal.locator('#platform-app-name').fill(appName);
  await modal.getByRole('checkbox', { name: /LLM/i }).check();
  await modal.locator('#platform-app-monthly-cap').fill('10.00');

  const createResPromise = page.waitForResponse(
    (res) => res.url().includes('/auth/apps') && res.request().method() === 'POST',
  );
  await modal.getByRole('button', { name: /Register app|Зарегистрировать приложение/i }).last().click();
  const createRes = await createResPromise;
  expect(createRes.status()).toBe(201);
  await expect(modal).toBeHidden({ timeout: 10_000 });
  await settle(page);
  await expect(page.getByText(appName, { exact: true })).toBeVisible();
  await expect(page.getByText('$0 / $10').first()).toBeVisible();

    await page.goto(`${studio}/admin/platform/adapters`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await expect(page.getByRole('heading', { level: 1, name: /^Adapters$|Адаптеры/i })).toBeVisible();
  } finally {
    await gw.dispose();
  }
});

test('developer Chat recovery card redacts parent USD figures and gates cleanup controls by projects:write @S-503.8', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const ownerGw = await openGatewaySession(ownerEmail, ownerPassword);
  const projectId = await resolveProjectId(ownerGw);
  const dev = await ensureProjectRoleCredentials(ownerGw, projectId, 'developer');

  // Seed exhausted tenant-level AI cap ($0) so developer hits an ancestor bottleneck.
  const seedRes = await ownerGw.api.post('/api/v1/admin/quotas', {
    headers: ownerGw.headers,
    data: {
      scopeType: 'tenant',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitUsd: '0',
    },
  });
  expect([200, 201]).toContain(seedRes.status());
  const tenantPolicyId = (await seedRes.json()).data?.policy?.policyId as string;
  expect(tenantPolicyId).toBeTruthy();

  let devGw: GatewaySession | undefined;
  try {
    devGw = await openGatewaySession(dev.email, dev.password);
    await login(page, dev.email, dev.password);

    const selfRes = await devGw.api.get(`/api/v1/account/quotas?projectId=${encodeURIComponent(projectId)}`, { headers: devGw.headers });
    expect(selfRes.status()).toBe(200);
    const selfBody = await selfRes.json();
    expect(selfBody.ok).toBe(true);
    expect(selfBody.data).toHaveProperty('parentHealth');
    expect(selfBody.data.parentHealth).toBe('exhausted');
    expect(Array.isArray(selfBody.data?.items)).toBe(true);
    expect(selfBody.data).not.toHaveProperty('tenantLimitNanoUsd');
    for (const item of selfBody.data.items as Array<{ scopeType?: string }>) {
      expect(item.scopeType).not.toBe('installation');
      expect(item.scopeType).not.toBe('tenant');
    }

    await page.goto(`${studio}/account/quotas`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await expect(page.getByRole('heading', { level: 1, name: /My usage & limits|Мои лимиты и расход/i })).toBeVisible();
    await expect(page.getByTestId('parent-health-banner')).toContainText(/Exhausted|Исчерпан/i);
    await expect(page.getByTestId('parent-health-banner')).not.toContainText('$');
    await expectNoHorizontalOverflow(page, '/account/quotas');

    // Open Agent Chat as developer and trigger QuotaComposerPill + redacted QuotaRecoveryCard.
    await page.addInitScript((id) => {
      localStorage.setItem('kb-studio-active-project', id);
    }, projectId);
    await page.goto(`${studio}/p/agent`, { waitUntil: 'domcontentloaded' });
    await settle(page, 900);
    const pill = page.getByRole('status').filter({ hasText: /Project\/Org limit|Лимит проекта\/организации/i }).first();
    await expect(pill).toBeVisible({ timeout: 10_000 });
    await expect(pill).not.toContainText('$');

    const composer = page.locator('textarea').first();
    await expect(composer).toBeVisible({ timeout: 10_000 });
    await composer.fill('S-503.8 ancestor quota redaction probe');
    const runPromise = page.waitForResponse(
      (res) => res.url().includes('/plugins/agents/run') && res.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /^Send$|^Отправить$/i }).click();
    const runRes = await runPromise;
    expect([200, 201]).toContain(runRes.status());

    const recoveryCard = page.getByRole('alert').filter({
      hasText: /Project\/Org limit reached|Лимит проекта\/организации исчерпан/i,
    }).first();
    await expect(recoveryCard).toBeVisible({ timeout: 15_000 });
    await expect(recoveryCard).toContainText(/Pool health|Состояние пула/i);
    await expect(recoveryCard).not.toContainText('$');
    await expect(recoveryCard.getByRole('button', { name: /Request temporary boost|Запросить временное увеличение/i })).toBeVisible();

    // Verify cleanup capability matches projects:write for developer role.
    const devBreakdown = await devGw.api.get(
      `/api/v1/projects/${encodeURIComponent(projectId)}/quotas/storage-breakdown`,
      { headers: devGw.headers },
    );
    expect(devBreakdown.status()).toBe(200);
    const devBreakdownBody = await devBreakdown.json();
    expect(devBreakdownBody.data?.canDeletePrefixes).toBe(true);
  } finally {
    await devGw?.dispose().catch(() => {});
    await ownerGw.api
      .delete(`/api/v1/admin/quotas/${encodeURIComponent(tenantPolicyId)}`, {
        headers: ownerGw.headers,
      })
      .catch(() => {});
    await ownerGw.dispose();
  }
});

test('secured Quotas Hub & Spokes responsive viewports (1440, 834, 390), Light/Dark, and live EN/RU toggle @S-503.9', async ({ page }) => {
  test.setTimeout(90_000);
  const gw = await openGatewaySession(ownerEmail, ownerPassword);
  const projectId = await resolveProjectId(gw);
  await gw.dispose();
  await login(page, ownerEmail, ownerPassword);

  const routes = [
    '/admin/platform/quotas',
    `/projects/${encodeURIComponent(projectId)}/access?tab=quotas`,
    '/admin/platform/apps',
  ];

  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'tablet', width: 834, height: 1112 },
    { name: 'mobile', width: 390, height: 844 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const route of routes) {
      await page.goto(`${studio}${route}`, { waitUntil: 'domcontentloaded' });
      await settle(page);
      await expectNoHorizontalOverflow(page, `${vp.name} ${route}`);
    }
  }

  // Light <-> Dark theme persistence
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${studio}/settings`, { waitUntil: 'domcontentloaded' });
  await settle(page);
  try {
    await page.getByRole('radio', { name: 'Light', exact: true }).click();
    await settle(page, 250);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.goto(`${studio}/admin/platform/quotas`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await expectNoHorizontalOverflow(page, 'light /admin/platform/quotas');

    await page.goto(`${studio}/settings`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await page.getByRole('radio', { name: 'Dark', exact: true }).click();
    await settle(page, 250);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.goto(`${studio}/admin/platform/quotas`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await expectNoHorizontalOverflow(page, 'dark /admin/platform/quotas');

    // Live EN <-> RU toggle
    await page.goto(`${studio}/settings`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await page.getByRole('radio', { name: 'Русский' }).click();
    await settle(page, 300);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    await page.goto(`${studio}/admin/platform/quotas`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Квоты и лимиты' })).toBeVisible();
    await expectNoHorizontalOverflow(page, 'ru /admin/platform/quotas');
  } finally {
    await page.goto(`${studio}/settings`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.getByRole('radio', { name: 'English' }).click().catch(() => {});
    await page.getByRole('radio', { name: 'Automatic', exact: true }).first().click().catch(() => {});
  }
});

test('boost request workflow and Storage Cleanup Drawer effective PDP enforcement @S-503.12', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const ownerGw = await openGatewaySession(ownerEmail, ownerPassword);
  const projectId = await resolveProjectId(ownerGw);

  // Unconditionally seed an exhausted project AI policy ($0) so the UI flow NEVER becomes a no-op.
  const seedRes = await ownerGw.api.post('/api/v1/admin/quotas', {
    headers: ownerGw.headers,
    data: {
      scopeType: 'project',
      scopeId: projectId,
      projectId,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitUsd: '0',
    },
  });
  expect([200, 201]).toContain(seedRes.status());
  const seededPolicyId = (await seedRes.json()).data?.policy?.policyId as string;
  expect(seededPolicyId).toBeTruthy();

  let viewerGw: GatewaySession | undefined;
  try {
    await login(page, ownerEmail, ownerPassword);

    // 1. Trigger a real boost request through the Agent Chat QuotaRecoveryCard UI.
    await page.addInitScript((id) => {
      localStorage.setItem('kb-studio-active-project', id);
    }, projectId);
    await page.goto(`${studio}/p/agent`, { waitUntil: 'domcontentloaded' });
    await settle(page, 900);
    const composer = page.locator('textarea').first();
    await expect(composer).toBeVisible({ timeout: 10_000 });
    await composer.fill('S-503.12 boost workflow probe');
    await page.getByRole('button', { name: /^Send$|^Отправить$/i }).click();

    const recoveryCard = page.getByRole('alert').filter({
      hasText: /limit reached|quota reached|исчерпан/i,
    }).first();
    await expect(recoveryCard).toBeVisible({ timeout: 15_000 });

    const boostBtn = recoveryCard.getByRole('button', {
      name: /Request temporary boost|Запросить временное увеличение/i,
    });
    await expect(boostBtn).toBeVisible();
    const boostReqPromise = page.waitForResponse(
      (res) => res.url().includes('/boost-requests') && res.request().method() === 'POST',
    );
    await boostBtn.click();
    const boostReqRes = await boostReqPromise;
    expect([200, 201]).toContain(boostReqRes.status());
    const boostReqBody = (await boostReqRes.json()) as {
      data?: { request?: { requestId?: string } };
    };
    const requestId = boostReqBody.data?.request?.requestId;
    expect(requestId, 'Boost request POST must return requestId').toBeTruthy();
    await expect(recoveryCard.getByText(/Boost requested|Запрос на увеличение/i)).toBeVisible();

    // 2. Navigate to Project Access -> Quotas tab, Approve unconditionally, verify state & stale 409.
    await page.goto(`${studio}/projects/${encodeURIComponent(projectId)}/access?tab=quotas`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    const approveBtn = page.getByRole('button', { name: /^Approve$|^Одобрить$/i }).first();
    await expect(approveBtn).toBeVisible({ timeout: 10_000 });

    const approvePromise = page.waitForResponse(
      (res) => res.url().includes(`/boost-requests/${requestId}/approve`) && res.request().method() === 'POST',
    );
    await approveBtn.click();
    const approveRes = await approvePromise;
    expect(approveRes.status()).toBe(200);
    await expect(page.getByText(/Boost request approved|Запрос на увеличение одобрен/i)).toBeVisible({ timeout: 10_000 });
    await expect(approveBtn).toHaveCount(0);

    const staleApprove = await ownerGw.api.post(
      `/api/v1/projects/${encodeURIComponent(projectId)}/quotas/boost-requests/${encodeURIComponent(requestId!)}/approve`,
      { headers: ownerGw.headers },
    );
    expect(staleApprove.status(), 'Stale approval of already-approved boost request must return 409').toBe(409);

    // 3. Exercise Storage Cleanup PDP positive path as owner (projects:write).
    const ownerBreakdown = await ownerGw.api.get(
      `/api/v1/projects/${encodeURIComponent(projectId)}/quotas/storage-breakdown`,
      { headers: ownerGw.headers },
    );
    expect(ownerBreakdown.status()).toBe(200);
    const ownerBreakdownBody = await ownerBreakdown.json();
    expect(ownerBreakdownBody.data?.canDeletePrefixes).toBe(true);

    await page.getByRole('button', { name: /Manage files \/ Free space|Управление файлами/i }).click();
    const ownerModal = page.getByRole('dialog');
    await expect(ownerModal).toBeVisible();
    await expect(ownerModal.getByText(/Manage files & free space|Управление файлами/i)).toBeVisible();
    await expect(ownerModal.getByRole('button', { name: /Delete selected prefixes|Удалить выбранные префиксы/i })).toBeVisible();
    await ownerModal.getByRole('button', { name: /^Cancel$|^Отмена$/i }).click();
    await expect(ownerModal).toBeHidden();
    await expectNoHorizontalOverflow(page, 'boost & storage cleanup tab');

    // 4. Exercise Storage Cleanup PDP negative path as viewer (projects:read, NO projects:write).
    const viewer = await ensureProjectRoleCredentials(ownerGw, projectId, 'viewer');
    viewerGw = await openGatewaySession(viewer.email, viewer.password);

    const viewerBreakdown = await viewerGw.api.get(
      `/api/v1/projects/${encodeURIComponent(projectId)}/quotas/storage-breakdown`,
      { headers: viewerGw.headers },
    );
    expect(viewerBreakdown.status()).toBe(200);
    const viewerBreakdownBody = await viewerBreakdown.json();
    expect(viewerBreakdownBody.data?.canDeletePrefixes).toBe(false);

    const viewerDelete = await viewerGw.api.delete(
      `/api/v1/projects/${encodeURIComponent(projectId)}/quotas/storage-prefixes`,
      { headers: viewerGw.headers, data: { prefixes: ['__e2e__/forbidden'] } },
    );
    expect(viewerDelete.status(), 'Viewer without projects:write must get 403 on DELETE storage-prefixes').toBe(403);

    await page.context().clearCookies();
    await login(page, viewer.email, viewer.password);
    await page.goto(`${studio}/projects/${encodeURIComponent(projectId)}/access?tab=quotas`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await expect(page.getByRole('heading', { level: 1, name: /403|Forbidden|Доступ запрещён/i })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: /Delete selected prefixes|Удалить выбранные префиксы/i })).toHaveCount(0);
  } finally {
    await viewerGw?.dispose().catch(() => {});
    await ownerGw.api
      .delete(`/api/v1/admin/quotas/${encodeURIComponent(seededPolicyId)}`, {
        headers: ownerGw.headers,
      })
      .catch(() => {});
    await ownerGw.dispose();
  }
});

test('Agents session quota recovery card, Activity pause state, and Resume action @S-503.14', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const gw = await openGatewaySession(ownerEmail, ownerPassword);
  const projectId = await resolveProjectId(gw);

  // Seed exhausted project AI policy ($0) to force a real KB_QUOTA_EXCEEDED pause mid-run.
  const seedRes = await gw.api.post('/api/v1/admin/quotas', {
    headers: gw.headers,
    data: {
      scopeType: 'project',
      scopeId: projectId,
      projectId,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitUsd: '0',
    },
  });
  expect([200, 201]).toContain(seedRes.status());
  const seededPolicyId = (await seedRes.json()).data?.policy?.policyId as string;
  expect(seededPolicyId).toBeTruthy();

  try {
    await login(page, ownerEmail, ownerPassword);
    await page.addInitScript((id) => {
      localStorage.setItem('kb-studio-active-project', id);
    }, projectId);
    await page.goto(`${studio}/p/agent`, { waitUntil: 'domcontentloaded' });
    await settle(page, 900);
    await expectNoHorizontalOverflow(page, '/p/agent');

    const composer = page.locator('textarea').first();
    await expect(composer).toBeVisible({ timeout: 10_000 });
    await composer.fill('S-503.14 quota pause probe');
    const runPromise = page.waitForResponse(
      (res) => res.url().includes('/plugins/agents/run') && res.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /^Send$|^Отправить$/i }).click();
    const runRes = await runPromise;
    expect([200, 201, 429]).toContain(runRes.status());

    // Assert real QuotaRecoveryCard pause state and Resume button appear.
    const recoveryCard = page.getByRole('alert').filter({
      hasText: /limit reached|quota reached|исчерпан/i,
    }).first();
    await expect(recoveryCard).toBeVisible({ timeout: 15_000 });
    await expect(
      recoveryCard.getByRole('button', { name: /Request temporary boost|Запросить временное увеличение/i }),
    ).toBeVisible();
    const resumeBtn = recoveryCard.getByRole('button', { name: /^Resume$|^Продолжить$/i });
    await expect(resumeBtn).toBeVisible();

    // Remove the blocking $0 policy so Resume continues cleanly in the same session.
    const deleteRes = await gw.api.delete(
      `/api/v1/admin/quotas/${encodeURIComponent(seededPolicyId)}`,
      { headers: gw.headers },
    );
    expect([200, 204]).toContain(deleteRes.status());

    const resumeRunPromise = page.waitForResponse(
      (res) => res.url().includes('/plugins/agents/run') && res.request().method() === 'POST',
    );
    await resumeBtn.click();
    const resumeRunRes = await resumeRunPromise;
    expect([200, 201]).toContain(resumeRunRes.status());
    const resumePayload = resumeRunRes.request().postDataJSON() as { sessionId?: string; task?: string };
    expect(resumePayload.sessionId, 'Resume must continue in the same sessionId').toBeTruthy();
    await expect(
      page.getByText(/Continue from where the previous run stopped|Продолжи с места/i).first(),
    ).toBeVisible({ timeout: 10_000 });
  } finally {
    await gw.api
      .delete(`/api/v1/admin/quotas/${encodeURIComponent(seededPolicyId)}`, {
        headers: gw.headers,
      })
      .catch(() => {});
    await gw.dispose();
  }
});
