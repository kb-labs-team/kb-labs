import crypto from 'node:crypto';
import { test, expect } from '@playwright/test';
import {
  startFailingOAuthLoopbackServer,
  startStrictOAuthMcpLoopbackServer,
} from '@kb-labs/e2e-shared/strict-oauth-loopback.js';
import {
  assertDeadClickFeedback,
  buildStudioMutationHeaders,
  trackPageErrors,
} from '@kb-labs/e2e-shared/studio-guards.js';
import { connectToInstalledStudio } from '../../installed-studio';

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const STUDIO = (process.env.STUDIO_URL ?? GATEWAY).replace(/\/+$/, '');

// case: S-436.1, S-436.3, S-436.4, S-436.5
test('unmocked Marketplace MCP catalog renders curated entries, enforces allowedRemoteDomains, opens detail page, and shows toast on Connect @S-436.1 @S-436.3 @S-436.4 @S-436.5', async ({ page }) => {
  await connectToInstalledStudio(page.request);
  const request = page.request;
  const initialRes = await request.get(`${GATEWAY}/api/v1/platform/mcp/servers?scope=platform`);
  expect(initialRes.status(), 'GET /api/v1/platform/mcp/servers must succeed').toBe(200);
  const initialData = (await initialRes.json()) as {
    data?: {
      mcpPolicy?: {
        allowUserMcpServers?: boolean;
        allowSharedOAuthGrants?: boolean;
        allowedRemoteDomains?: string[];
        catalogFeeds?: Array<{ id: string; name: string; url: string; enabled: boolean }>;
      };
    };
  };
  const originalPolicy = initialData.data?.mcpPolicy ?? {
    allowUserMcpServers: true,
    allowSharedOAuthGrants: true,
    allowedRemoteDomains: [],
    catalogFeeds: [],
  };

  const allowedId = `e2e-figma-${crypto.randomBytes(3).toString('hex')}`;
  const blockedId = `e2e-linear-${crypto.randomBytes(3).toString('hex')}`;

  try {
    // 1) Real catalog endpoint returns curated entries.
    const catalogRes = await request.get(`${GATEWAY}/api/v1/platform/mcp/catalog`);
    expect(catalogRes.status()).toBe(200);
    const catalogJson = (await catalogRes.json()) as { data?: { entries?: Array<{ id: string }> } };
    const ids = (catalogJson.data?.entries ?? []).map((e) => e.id);
    expect(ids).toContain('figma');
    expect(ids).toContain('linear');
    expect(ids).toContain('context7');

    // 2) Real Studio UI renders catalog, opens unified detail page, and connects Context7 with a visible toast.
    await page.goto(`${STUDIO}/marketplace?tab=discover&kind=mcp-server`, { waitUntil: 'domcontentloaded' });
    const figmaLink = page.getByRole('link', { name: 'Figma' }).first();
    await expect(figmaLink).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Linear').first()).toBeVisible();

    await figmaLink.click();
    await expect(page).toHaveURL(/\/marketplace\/mcp\/figma/, { timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'Figma' })).toBeVisible();
    await expect(page.getByText('kb mcp config')).toBeVisible();
    await expect(page.getByText('https://mcp.figma.com/mcp').first()).toBeVisible();
    await expect(page.getByRole('link', { name: /Documentation|Документация/i })).toHaveAttribute('href', 'https://developers.figma.com/docs/figma-mcp-server/');
    await page.getByRole('tab', { name: /Configuration|Конфигурация/i }).click();
    await expect(page.getByText(/"mcpServers"/)).toBeVisible();

    // Connect Context7 (non-OAuth curated server) and assert a real visible .ant-message toast appears.
    await page.goto(`${STUDIO}/marketplace/mcp/context7`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Context7' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: /^Connect$|^Подключить$/i }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('code').first()).toBeVisible();
    await dialog.getByRole('button', { name: /^Connect$|^Подключить$/i }).click();
    await expect(page.locator('.ant-message-notice').first()).toBeVisible({ timeout: 10_000 });

    // Confirm Context7 appears on Installed linking to /marketplace/mcp/context7.
    await page.goto(`${STUDIO}/marketplace?kind=mcp-server`, { waitUntil: 'domcontentloaded' });
    const installedLink = page.getByRole('link', { name: 'Context7' }).first();
    await expect(installedLink).toBeVisible({ timeout: 10_000 });
    await expect(installedLink).toHaveAttribute('href', /\/marketplace\/mcp\/context7/);

    // 3) Real domain allowlist enforcement via PATCH /policy + PUT /servers.
    const patchRes = await request.patch(`${GATEWAY}/api/v1/platform/mcp/policy`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY, { json: true }),
      data: { allowedRemoteDomains: ['mcp.figma.com'] },
    });
    expect(patchRes.status()).toBe(200);

    const blockedRes = await request.put(`${GATEWAY}/api/v1/platform/mcp/servers`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY, { json: true }),
      data: {
        scope: 'platform',
        config: {
          id: blockedId,
          name: 'Blocked Linear',
          transport: 'http',
          url: 'https://mcp.linear.app/mcp',
          enabled: true,
          allowedTools: [],
        },
      },
    });
    expect(blockedRes.status()).toBe(403);

    const allowedRes = await request.put(`${GATEWAY}/api/v1/platform/mcp/servers`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY, { json: true }),
      data: {
        scope: 'platform',
        config: {
          id: allowedId,
          name: 'Allowed Figma',
          transport: 'http',
          url: 'https://mcp.figma.com/mcp',
          enabled: true,
          allowedTools: [],
        },
      },
    });
    expect(allowedRes.status()).toBe(200);
  } finally {
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/context7?scope=platform`, { headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }) }).catch(() => undefined);
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${allowedId}?scope=platform`, { headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }) }).catch(() => undefined);
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${blockedId}?scope=platform`, { headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }) }).catch(() => undefined);
    await request.patch(`${GATEWAY}/api/v1/platform/mcp/policy`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY, { json: true }),
      data: { allowedRemoteDomains: originalPolicy.allowedRemoteDomains ?? [] },
    }).catch(() => undefined);
  }
});

// case: S-437.1
test('unmocked OAuth 2.1 start, callback, test discovery, and disconnect lifecycle without leaking tokens @S-437.1', async ({ page }) => {
  await connectToInstalledStudio(page.request);
  const request = page.request;
  const mock = await startStrictOAuthMcpLoopbackServer();
  const serverId = `e2e-oauth-${crypto.randomBytes(3).toString('hex')}`;
  try {
    const infoRes = await request.get(`${GATEWAY}/api/v1/platform/mcp/servers?scope=platform`);
    expect(infoRes.status()).toBe(200);
    const info = (await infoRes.json()) as { data?: { securedMode?: boolean } };
    const securedMode = Boolean(info.data?.securedMode);

    const saveRes = await request.put(`${GATEWAY}/api/v1/platform/mcp/servers`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY, { json: true }),
      data: {
        scope: 'platform',
        config: {
          id: serverId,
          name: 'E2E OAuth Mock',
          transport: 'http',
          url: `${mock.baseUrl}/mcp`,
          auth: { type: 'oauth', credentialMode: 'per-user', authorizationServer: mock.baseUrl },
          enabled: true,
          allowedTools: ['e2e_ping'],
        },
      },
    });

    if (securedMode) {
      // Loopback HTTP OAuth target must be rejected by SSRF policy in secured mode.
      expect(saveRes.status()).toBe(403);
      return;
    }
    expect(saveRes.status()).toBe(200);

    const pageErrors = trackPageErrors(page);

    // Exercise the actual UI Authorize button (no page.evaluate(fetch) bypass!).
    await page.goto(`${STUDIO}/marketplace/mcp/${serverId}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(/Authorization required|Требуется авторизация/i).first()).toBeVisible({ timeout: 15_000 });
    const authorizeButton = page.getByRole('button', {
      name: /Authorize with E2E OAuth Mock|Авторизовать через E2E OAuth Mock/i,
    });
    await expect(authorizeButton).toBeVisible();

    const startResponsePromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/platform/mcp/oauth/start') && res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await authorizeButton.click();
    const startResponse = await startResponsePromise;
    expect(startResponse.status()).toBe(200);
    // Avoid reading response body after the browser has already navigated away via window.location.assign(authUrl).
    expect(mock.wasDcrCalled()).toBe(true);

    // Real browser follows window.location.assign(authUrl) -> mock AS (strict HTTPS CIMD + PKCE S256)
    // -> Host callback -> Studio redirect with ?oauth=connected.
    await expect(page).toHaveURL(new RegExp(`oauth=connected.*serverId=${serverId}`), { timeout: 15_000 });
    expect(mock.getLastClientId()).toMatch(/^dcr_e2e_client_/);
    const pageText = await page.locator('body').innerText();
    expect(pageText).not.toContain(mock.mockBearer);
    pageErrors.assertNone();

    // Confirm detail page now reflects the connected OAuth state after real round-trip.
    await page.goto(`${STUDIO}/marketplace/mcp/${serverId}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(/Connected|Подключено/i).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: /Authorize with E2E OAuth Mock|Авторизовать через E2E OAuth Mock/i })).toHaveCount(0);

    // Real Host-side discovery test using the encrypted Vault token.
    const testRes = await request.post(`${GATEWAY}/api/v1/platform/mcp/test`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY, { json: true }),
      data: { scope: 'platform', id: serverId },
    });
    expect(testRes.status()).toBe(200);
    const testRaw = await testRes.text();
    expect(testRaw).not.toContain(mock.mockBearer);
    expect(testRaw).toContain('e2e_ping');

    // Real disconnect clears the encrypted Vault grant.
    const delGrantRes = await request.delete(
      `${GATEWAY}/api/v1/platform/mcp/oauth/grants/${serverId}?scope=platform&grantKind=per-user`,
      { headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }) },
    );
    expect(delGrantRes.status()).toBe(200);
    expect((await delGrantRes.json()).data?.removed).toBe(true);
  } finally {
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/oauth/grants/${serverId}?scope=platform&grantKind=per-user`, { headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }) }).catch(() => undefined);
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${serverId}?scope=platform`, { headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }) }).catch(() => undefined);
    await mock.close();
  }
});

// case: S-437.1
test('clicking Authorize on a broken OAuth provider surfaces a visible error alert and toast (no dead click) @S-437.1', async ({ page }) => {
  await connectToInstalledStudio(page.request);
  const request = page.request;
  const serverId = `e2e-oauth-fail-${crypto.randomBytes(3).toString('hex')}`;
  // Real local loopback HTTP server returning 503 on OAuth metadata discovery (zero page.route mocks).
  const failingAs = await startFailingOAuthLoopbackServer({
    status: 503,
    error: 'temporarily_unavailable',
    errorDescription: 'Provider offline',
  });
  try {
    const infoRes = await request.get(`${GATEWAY}/api/v1/platform/mcp/servers?scope=platform`);
    expect(infoRes.status()).toBe(200);
    const info = (await infoRes.json()) as { data?: { securedMode?: boolean } };
    if (Boolean(info.data?.securedMode)) {
      return;
    }

    const saveRes = await request.put(`${GATEWAY}/api/v1/platform/mcp/servers`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY, { json: true }),
      data: {
        scope: 'platform',
        config: {
          id: serverId,
          name: 'Broken OAuth AS',
          transport: 'http',
          url: `${failingAs.baseUrl}/mcp`,
          auth: { type: 'oauth', credentialMode: 'per-user', authorizationServer: failingAs.baseUrl },
          enabled: true,
          allowedTools: [],
        },
      },
    });
    expect(saveRes.status()).toBe(200);

    const pageErrors = trackPageErrors(page);

    await page.goto(`${STUDIO}/marketplace/mcp/${serverId}`, { waitUntil: 'domcontentloaded' });
    const authorizeButton = page.getByRole('button', {
      name: /Authorize with Broken OAuth AS|Авторизовать через Broken OAuth AS/i,
    });
    await expect(authorizeButton).toBeVisible({ timeout: 15_000 });
    // Dead-click invariant: user MUST see both an in-viewport alert/banner and a visible React 19 message toast.
    const startResponsePromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/platform/mcp/oauth/start') && res.request().method() === 'POST',
      { timeout: 10_000 },
    );
    await authorizeButton.click();
    const startResponse = await startResponsePromise;
    expect(startResponse.status()).toBeGreaterThanOrEqual(400);
    expect(failingAs.requestCount()).toBeGreaterThan(0);

    await assertDeadClickFeedback(page);
    await expect(page).toHaveURL(new RegExp(`/marketplace/mcp/${serverId}`));
    pageErrors.assertNone();
  } finally {
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${serverId}?scope=platform`, { headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }) }).catch(() => undefined);
    await failingAs.close();
  }
});

// case: S-438.1, S-438.2
test('unmocked Import mcp.json drawer rejects plaintext secrets without echoing and persists valid imported servers @S-438.1 @S-438.2', async ({ page }) => {
  await connectToInstalledStudio(page.request);
  const request = page.request;
  const validId = `e2e-imp-${crypto.randomBytes(3).toString('hex')}`;
  const secretVal = ['e2e', 'never', 'echo', crypto.randomBytes(4).toString('hex')].join('_');

  try {
    await page.goto(`${STUDIO}/admin/platform/mcp`, { waitUntil: 'domcontentloaded' });
    const importBtn = page.getByRole('button', { name: /Import mcp\.json|Импорт mcp\.json/i }).first();
    await expect(importBtn).toBeVisible({ timeout: 15_000 });
    await importBtn.click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const textarea = dialog.locator('textarea').first();

    // 1) Plaintext secret rejected by real Host /import/preview without echoing secret.
    await textarea.fill(
      JSON.stringify({
        mcpServers: {
          badSecret: {
            url: 'https://mcp.example.com/mcp',
            headers: { Authorization: `Bearer ${secretVal}` },
          },
        },
      }),
    );
    await dialog.getByRole('button', { name: /Preview|Проверить|Предпросмотр/i }).click();
    await expect(dialog.getByTestId('mcp-import-preview-list').getByText(/badSecret/i)).toBeVisible({ timeout: 10_000 });
    expect(await dialog.innerText()).not.toContain(secretVal);

    // 2) Valid entry previews and imports into real Host registry.
    await textarea.fill(
      JSON.stringify({
        mcpServers: {
          [validId]: {
            type: 'streamable-http',
            url: 'https://mcp.context7.com/mcp',
          },
        },
      }),
    );
    await dialog.getByRole('button', { name: /Preview|Проверить|Предпросмотр/i }).click();
    await expect(dialog.getByTestId('mcp-import-preview-list').getByText(new RegExp(validId)).first()).toBeVisible({ timeout: 10_000 });
    const confirmBtn = dialog.getByRole('button', { name: /^Import|^Импортировать/i });
    await expect(confirmBtn).toBeEnabled({ timeout: 10_000 });
    await confirmBtn.click();

    // Verify real persistence on Host.
    await expect
      .poll(async () => {
        const res = await request.get(`${GATEWAY}/api/v1/platform/mcp/servers?scope=platform`);
        const json = (await res.json()) as { data?: { servers?: Array<{ id: string }> } };
        return (json.data?.servers ?? []).some((s) => s.id === validId);
      }, { timeout: 10_000 })
      .toBe(true);
  } finally {
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${validId}?scope=platform`, { headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }) }).catch(() => undefined);
  }
});
