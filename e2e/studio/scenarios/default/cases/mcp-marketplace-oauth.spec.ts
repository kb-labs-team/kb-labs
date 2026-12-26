import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test, expect, type Page } from '@playwright/test';
import { connectToInstalledStudio } from '../../installed-studio';

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const STUDIO = (process.env.STUDIO_URL ?? GATEWAY).replace(/\/+$/, '');

async function mutationHeaders(page: Page, withJson: boolean): Promise<Record<string, string>> {
  const cookies = await page.context().cookies(GATEWAY).catch(() => []);
  const csrf = cookies.find((c) => c.name === 'kb_csrf')?.value;
  return {
    Origin: GATEWAY,
    ...(withJson ? { 'Content-Type': 'application/json' } : {}),
    ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}),
  };
}

async function startMockOAuthMcpServer() {
  const issuedCodes = new Map<string, string>();
  const mockBearer = ['mock', 'oauth', 'e2e', crypto.randomBytes(4).toString('hex')].join('_');
  let baseUrl = '';

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', baseUrl || 'http://127.0.0.1');
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          revocation_endpoint: `${baseUrl}/revoke`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ['S256'],
        }),
      );
      return;
    }
    if (u.pathname === '/authorize' && req.method === 'GET') {
      const redirectUri = u.searchParams.get('redirect_uri');
      const state = u.searchParams.get('state');
      const codeChallenge = u.searchParams.get('code_challenge');
      if (!redirectUri || !state || !codeChallenge) {
        res.writeHead(400).end('missing params');
        return;
      }
      const code = `code_${crypto.randomBytes(6).toString('hex')}`;
      issuedCodes.set(code, codeChallenge);
      const dest = new URL(redirectUri);
      dest.searchParams.set('code', code);
      dest.searchParams.set('state', state);
      dest.searchParams.set('iss', baseUrl);
      res.writeHead(302, { Location: dest.href });
      res.end();
      return;
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const expectedChallenge = issuedCodes.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
        if (!expectedChallenge || computed !== expectedChallenge) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: mockBearer,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'read',
          }),
        );
      });
      return;
    }
    if (u.pathname === '/revoke' && req.method === 'POST') {
      res.writeHead(200).end();
      return;
    }
    if (u.pathname === '/mcp' && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${mockBearer}`) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string };
        if (rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (rpc.method === 'initialize') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mock-e2e', version: '1.0' } },
            }),
          );
          return;
        }
        if (rpc.method === 'tools/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [{ name: 'e2e_ping', description: 'Ping from mock OAuth MCP', inputSchema: { type: 'object' } }],
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'e2e-pong' }] } }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', r);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    mockBearer,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      }),
  };
}

// case: S-436.1, S-436.3
test('unmocked Marketplace MCP catalog renders curated entries, enforces allowedRemoteDomains, and opens Connect drawer', async ({ page }) => {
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

    // 2) Real Studio UI renders catalog and opens Connect drawer.
    await page.goto(`${STUDIO}/marketplace?tab=discover&kind=mcp-server`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Figma').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Linear').first()).toBeVisible();
    await page.getByRole('button', { name: /Connect|Подключить/i }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('code').first()).toBeVisible();
    await page.keyboard.press('Escape');

    // 3) Real domain allowlist enforcement via PATCH /policy + PUT /servers.
    const patchRes = await request.patch(`${GATEWAY}/api/v1/platform/mcp/policy`, {
      headers: await mutationHeaders(page, true),
      data: { allowedRemoteDomains: ['mcp.figma.com'] },
    });
    expect(patchRes.status()).toBe(200);

    const blockedRes = await request.put(`${GATEWAY}/api/v1/platform/mcp/servers`, {
      headers: await mutationHeaders(page, true),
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
      headers: await mutationHeaders(page, true),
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
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${allowedId}?scope=platform`, { headers: await mutationHeaders(page, false) }).catch(() => undefined);
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${blockedId}?scope=platform`, { headers: await mutationHeaders(page, false) }).catch(() => undefined);
    await request.patch(`${GATEWAY}/api/v1/platform/mcp/policy`, {
      headers: await mutationHeaders(page, true),
      data: { allowedRemoteDomains: originalPolicy.allowedRemoteDomains ?? [] },
    }).catch(() => undefined);
  }
});

// case: S-437.1
test('unmocked OAuth 2.1 start, callback, test discovery, and disconnect lifecycle without leaking tokens', async ({ page }) => {
  await connectToInstalledStudio(page.request);
  const request = page.request;
  const mock = await startMockOAuthMcpServer();
  const serverId = `e2e-oauth-${crypto.randomBytes(3).toString('hex')}`;
  try {
    const infoRes = await request.get(`${GATEWAY}/api/v1/platform/mcp/servers?scope=platform`);
    expect(infoRes.status()).toBe(200);
    const info = (await infoRes.json()) as { data?: { securedMode?: boolean } };
    const securedMode = Boolean(info.data?.securedMode);

    const saveRes = await request.put(`${GATEWAY}/api/v1/platform/mcp/servers`, {
      headers: await mutationHeaders(page, true),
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

    await page.goto(`${STUDIO}/admin/platform/mcp`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('E2E OAuth Mock').first()).toBeVisible({ timeout: 15_000 });

    // Start real OAuth flow inside browser context so HttpOnly SameSite=Lax tx cookie is stored.
    const startResult = await page.evaluate(async (id) => {
      const csrf = document.cookie.match(/(?:^|;\s*)kb_csrf=([^;]+)/)?.[1];
      const r = await fetch('/api/v1/platform/mcp/oauth/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}),
        },
        credentials: 'include',
        body: JSON.stringify({
          scope: 'platform',
          serverId: id,
          grantKind: 'per-user',
          returnPath: '/admin/platform/mcp',
        }),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    }, serverId);

    expect(startResult.status, JSON.stringify(startResult)).toBe(200);
    const authUrl = (startResult.body as { data?: { authorizationUrl?: string } })?.data?.authorizationUrl;
    expect(authUrl).toBeTruthy();

    // Navigate through mock AS -> Host callback -> Studio redirect with ?oauth=connected.
    await page.goto(authUrl!, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(new RegExp(`oauth=connected.*serverId=${serverId}`), { timeout: 15_000 });
    const pageText = await page.locator('body').innerText();
    expect(pageText).not.toContain(mock.mockBearer);

    // Real Host-side discovery test using the encrypted Vault token.
    const testRes = await request.post(`${GATEWAY}/api/v1/platform/mcp/test`, {
      headers: await mutationHeaders(page, true),
      data: { scope: 'platform', id: serverId },
    });
    expect(testRes.status()).toBe(200);
    const testRaw = await testRes.text();
    expect(testRaw).not.toContain(mock.mockBearer);
    expect(testRaw).toContain('e2e_ping');

    // Real disconnect clears the encrypted Vault grant.
    const delGrantRes = await request.delete(
      `${GATEWAY}/api/v1/platform/mcp/oauth/grants/${serverId}?scope=platform&grantKind=per-user`,
      { headers: await mutationHeaders(page, false) },
    );
    expect(delGrantRes.status()).toBe(200);
    expect((await delGrantRes.json()).data?.removed).toBe(true);
  } finally {
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/oauth/grants/${serverId}?scope=platform&grantKind=per-user`, { headers: await mutationHeaders(page, false) }).catch(() => undefined);
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${serverId}?scope=platform`, { headers: await mutationHeaders(page, false) }).catch(() => undefined);
    await mock.close();
  }
});

// case: S-438.1, S-438.2
test('unmocked Import mcp.json drawer rejects plaintext secrets without echoing and persists valid imported servers', async ({ page }) => {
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
    await request.delete(`${GATEWAY}/api/v1/platform/mcp/servers/${validId}?scope=platform`, { headers: await mutationHeaders(page, false) }).catch(() => undefined);
  }
});
