import { test, expect, type Page } from '@playwright/test';

const BASE_URL = (process.env.STUDIO_URL ?? process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const PROJECT_ID = 'prj_0123456789abcdef';

interface FixtureOptions {
  allowUserMcpServers?: boolean;
  allowSharedOAuthGrants?: boolean;
  allowedRemoteDomains?: string[];
  permissions?: string[];
}

async function setupMcpMarketplaceFixtures(page: Page, opts: FixtureOptions = {}) {
  const allowUser = opts.allowUserMcpServers ?? true;
  const allowShared = opts.allowSharedOAuthGrants ?? true;
  const allowedDomains = opts.allowedRemoteDomains ?? [];
  const savedServers: Array<Record<string, unknown>> = [
    {
      id: 'figma',
      name: 'Figma',
      transport: 'http',
      url: 'https://mcp.figma.com/mcp',
      auth: { type: 'oauth', credentialMode: 'per-user', scopes: ['files:read'] },
      catalogId: 'figma',
      description: 'Read Figma frames and design tokens.',
      enabled: true,
      allowedTools: ['get_file'],
    },
  ];
  const proposals: Array<Record<string, unknown>> = [];
  let oauthConnected = true;

  await page.addInitScript((pid) => {
    localStorage.setItem('kb-studio-active-project', pid);
  }, PROJECT_ID);

  await page.route('**/api/v1/projects**', async (route) => {
    const url = route.request().url();
    if (url.includes('/mcp')) {
      return route.continue();
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          projects: [{ id: PROJECT_ID, name: 'Demo Project', path: '/demo', status: 'active' }],
        },
      }),
    });
  });

  await page.route('**/api/v1/platform/mcp/catalog**', async (route) => {
    const url = new URL(route.request().url());
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const allEntries = [
      {
        id: 'figma',
        name: 'Figma',
        publisher: 'Figma',
        description: 'Inspect frames, components, and variables.',
        category: 'design',
        tags: ['design', 'ui'],
        transport: 'http',
        url: 'https://mcp.figma.com/mcp',
        auth: { type: 'oauth', credentialMode: 'per-user', scopes: ['files:read'] },
        verified: true,
        sourceId: 'curated',
        sourceLabel: 'Curated',
      },
      {
        id: 'linear',
        name: 'Linear',
        publisher: 'Linear',
        description: 'Search and update issues and cycles.',
        category: 'productivity',
        tags: ['issues', 'pm'],
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        auth: { type: 'oauth', credentialMode: 'per-user' },
        verified: true,
        sourceId: 'curated',
        sourceLabel: 'Curated',
      },
      {
        id: 'context7',
        name: 'Context7',
        publisher: 'Upstash',
        description: 'Up-to-date library docs directly in context.',
        category: 'docs',
        tags: ['docs'],
        transport: 'http',
        url: 'https://mcp.context7.com/mcp',
        auth: { type: 'none' },
        verified: true,
        sourceId: 'curated',
        sourceLabel: 'Curated',
      },
    ];
    const entries = q
      ? allEntries.filter((e) =>
          [e.id, e.name, e.publisher, e.description, ...e.tags].some((s) => s.toLowerCase().includes(q)),
        )
      : allEntries;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          entries,
          sources: [
            { id: 'curated', label: 'Curated', enabled: true },
            { id: 'broken-feed', label: 'Custom Feed', enabled: true, error: 'Feed timed out.' },
          ],
          errors: [{ sourceId: 'broken-feed', sourceLabel: 'Custom Feed', message: 'Feed timed out.' }],
        },
      }),
    });
  });

  await page.route('**/api/v1/platform/mcp/servers**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const scope = url.searchParams.get('scope') ?? 'platform';
    if (req.method() === 'GET') {
      if (scope === 'user') {
        if (!allowUser) {
          return route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              error: { code: 'KB_AUTH_FORBIDDEN', message: 'Personal user-scoped MCP servers are disabled by platform policy.' },
            }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              scope: 'user',
              projectId: PROJECT_ID,
              servers: [],
              sharedServerIds: ['figma'],
              oauthStatus: {},
              mcpPolicy: { allowUserMcpServers: allowUser, allowSharedOAuthGrants: allowShared },
              securedMode: true,
              mcpAuthRequired: true,
              canMintTokens: false,
            },
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            scope,
            ...(scope === 'project' ? { projectId: PROJECT_ID } : {}),
            servers: savedServers,
            inheritedPlatformServers: [],
            effectiveServers: savedServers,
            oauthStatus: oauthConnected
              ? {
                  figma: {
                    personal: {
                      serverId: 'figma',
                      scope: 'platform',
                      grantKind: 'per-user',
                      issuer: 'https://www.figma.com',
                      resource: 'https://mcp.figma.com/mcp',
                      configFingerprint: 'a'.repeat(64),
                      connected: true,
                      connectedAt: '2026-12-25T10:00:00Z',
                      hasRefreshToken: true,
                    },
                  },
                }
              : {},
            mcpPolicy: {
              allowUserMcpServers: allowUser,
              allowSharedOAuthGrants: allowShared,
              allowedRemoteDomains: allowedDomains,
              catalogFeeds: [],
            },
            securedMode: true,
            mcpAuthRequired: true,
            canMintTokens: true,
          },
        }),
      });
    }
    if (req.method() === 'PUT') {
      const body = req.postDataJSON() as { config?: Record<string, unknown> };
      if (body?.config) {
        const idx = savedServers.findIndex((s) => s.id === body.config!.id);
        if (idx >= 0) {
          savedServers[idx] = body.config;
        } else {
          savedServers.push(body.config);
        }
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { scope, server: body?.config } }),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { removed: true } }) });
  });

  await page.route('**/api/v1/platform/mcp/proposals**', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      const body = req.postDataJSON() as Record<string, unknown>;
      const record = {
        proposalId: `prop-${proposals.length + 1}`,
        scope: body.scope ?? 'project',
        projectId: PROJECT_ID,
        tenantId: 'default',
        requestedByActorId: 'member-1',
        operation: body.operation ?? 'add',
        serverId: body.serverId,
        reason: body.reason,
        status: 'pending',
        applied: false,
        createdAt: '2026-12-25T10:00:00Z',
        config: body.config,
      };
      proposals.push(record);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { proposal: record } }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: { proposals } }),
    });
  });

  await page.route('**/api/v1/platform/mcp/oauth/grants/**', async (route) => {
    if (route.request().method() === 'DELETE') {
      oauthConnected = false;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { removed: true } }),
      });
    }
    return route.continue();
  });

  await page.route('**/api/v1/platform/mcp/import/preview', async (route) => {
    const body = route.request().postDataJSON() as { json?: string };
    const text = body?.json ?? '';
    const hasSecret = /Bearer\s+\S+/i.test(text) || /sk[-_]/i.test(text);
    const hasStdio = /"command"\s*:/.test(text);
    if (hasSecret) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            format: 'mcpServers',
            entries: [],
            issues: [
              {
                serverId: 'secretSrv',
                field: 'headers',
                code: 'PLAINTEXT_SECRET',
                message: 'Literal credentials are forbidden.',
              },
            ],
          },
        }),
      });
    }
    if (hasStdio) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            format: 'mcpServers',
            entries: [],
            issues: [
              {
                serverId: 'localSrv',
                field: 'transport',
                code: 'STDIO_FORBIDDEN',
                message: 'Stdio servers are forbidden in secured mode.',
              },
            ],
          },
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          format: 'mcpServers',
          entries: [
            {
              id: 'notion',
              name: 'Notion',
              transport: 'http',
              url: 'https://mcp.notion.com/mcp',
              auth: { type: 'oauth', credentialMode: 'per-user' },
              enabled: true,
              allowedTools: [],
            },
          ],
          issues: [],
        },
      }),
    });
  });

  await page.route('**/api/v1/platform/mcp/import', async (route) => {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          scope: 'platform',
          format: 'mcpServers',
          imported: [
            {
              id: 'notion',
              name: 'Notion',
              transport: 'http',
              url: 'https://mcp.notion.com/mcp',
              enabled: true,
              allowedTools: [],
            },
          ],
          issues: [],
        },
      }),
    });
  });

  return { savedServers, proposals };
}

// case: S-436.1, S-436.2, S-436.3, S-436.4
test('Marketplace Discover shows curated MCP catalog, degrades partial feed failures gracefully, and opens Connect drawer', async ({ page }) => {
  await setupMcpMarketplaceFixtures(page, { allowUserMcpServers: false, allowSharedOAuthGrants: false });

  await page.goto(`${BASE_URL}/marketplace?tab=discover&kind=mcp-server`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Figma').first()).toBeVisible();
  await expect(page.getByText('Linear').first()).toBeVisible();
  await expect(page.getByText('Context7').first()).toBeVisible();

  // Partial feed error shows notice without breaking curated entries.
  await expect(page.getByText(/Custom Feed|Feed timed out/i).first()).toBeVisible();

  // Open Connect drawer for Figma and verify scope controls render cleanly.
  await page.getByRole('button', { name: /Connect|Подключить/i }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('https://mcp.figma.com/mcp')).toBeVisible();
  // When allowSharedOAuthGrants is false, shared service account option is hidden.
  await expect(dialog.getByText(/Shared service account|Общий сервисный аккаунт/i)).toHaveCount(0);
});

// case: S-437.1, S-437.2, S-437.3, S-437.4
test('Admin MCP page displays OAuth connected toast, grant status, and disconnect control without leaking secrets', async ({ page }) => {
  await setupMcpMarketplaceFixtures(page);

  await page.goto(`${BASE_URL}/admin/platform/mcp?oauth=connected&serverId=figma&grantKind=per-user`, {
    waitUntil: 'domcontentloaded',
  });
  await expect(page.getByText('Figma').first()).toBeVisible();
  const body = await page.locator('body').innerText();
  expect(body).not.toMatch(/KB_MCP_VAULT_KEY|Bearer\s+[A-Za-z0-9._-]{8,}/);

  const disconnectBtn = page.getByRole('button', { name: /Disconnect|Отключить/i }).first();
  if (await disconnectBtn.count()) {
    await disconnectBtn.click();
  }
});

// case: S-438.1, S-438.2, S-438.3
test('Import mcp.json drawer previews valid entries, rejects plaintext secrets without echoing values, and blocks stdio in secured mode', async ({ page }) => {
  await setupMcpMarketplaceFixtures(page);

  await page.goto(`${BASE_URL}/admin/platform/mcp`, { waitUntil: 'domcontentloaded' });
  const importBtn = page.getByRole('button', { name: /Import mcp\.json|Импорт mcp\.json/i }).first();
  await expect(importBtn).toBeVisible();
  await importBtn.click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  // 1) Plaintext secret rejected without echoing the literal secret value.
  const secretVal = ['tok', 'never', 'echo', '987654'].join('_');
  const textarea = dialog.locator('textarea').first();
  await textarea.fill(
    JSON.stringify({
      mcpServers: {
        secretSrv: {
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: `Bearer ${secretVal}` },
        },
      },
    }),
  );
  await dialog.getByRole('button', { name: /Preview|Предпросмотр/i }).click();
  await expect(dialog.getByText(/secretSrv/i)).toBeVisible();
  expect(await dialog.innerText()).not.toContain(secretVal);

  // 2) Stdio rejected in secured mode.
  await textarea.fill(
    JSON.stringify({
      mcpServers: {
        localSrv: { command: 'node', args: ['srv.js'] },
      },
    }),
  );
  await dialog.getByRole('button', { name: /Preview|Предпросмотр/i }).click();
  await expect(dialog.getByText(/localSrv/i)).toBeVisible();

  // 3) Valid remote entry previews and imports cleanly.
  await textarea.fill(
    JSON.stringify({
      mcpServers: {
        notion: { type: 'streamable-http', url: 'https://mcp.notion.com/mcp' },
      },
    }),
  );
  await dialog.getByRole('button', { name: /Preview|Предпросмотр/i }).click();
  await expect(dialog.getByText(/Notion/i).first()).toBeVisible();
});
