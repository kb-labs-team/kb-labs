import { test, expect } from '@playwright/test';
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import { connectToInstalledStudio, openInstalledStudio, readStudioRegistry } from '../../installed-studio';

function requireActiveProjectId(): string {
  const projectId = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID;
  expect(projectId, 'Live Agents MCP verification requires KB_STUDIO_PROJECT_ID or KB_PROJECT_ID').toBeTruthy();
  return projectId!;
}

function mcpServersUrl(projectId: string): string {
  return `${GATEWAY.replace(/\/+$/, '')}${projectServicePath(projectId, 'rest', 'plugins/agents/settings/mcp/servers')}`;
}

const enabled = process.env.KB_LIVE_AGENTS_MCP_JOURNEY === '1';

test.beforeEach(async ({ request }) => {
  test.skip(!enabled, 'Enabled by KB_LIVE_AGENTS_MCP_JOURNEY=1 when @kb-labs/agents is installed');
  const plugins = await readStudioRegistry(request);
  const hasAgents = plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents');
  expect(hasAgents, 'Expected @kb-labs/agents to be installed in the live Studio registry (no silent skip)').toBe(true);
});

test('live agents MCP settings load cleanly without auto-connecting or leaking secrets @S-374.9', async ({ page, request }) => {
  const projectId = requireActiveProjectId();
  await connectToInstalledStudio(request);

  // Verify the real mounted project-scoped REST route (no page.route mocks).
  const initialRes = await request.get(mcpServersUrl(projectId));
  expect(initialRes.status(), 'GET /plugins/agents/settings/mcp/servers must succeed').toBe(200);
  const initialRaw = await initialRes.text();
  expect(initialRaw).not.toMatch(/Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9]+|gh[pousr]_[A-Za-z0-9]+/i);
  const initialBody = JSON.parse(initialRaw) as {
    data?: { servers?: Array<{ id: string; enabled: boolean }>; builtin?: { id: string; url: string } };
    servers?: Array<{ id: string; enabled: boolean }>;
    builtin?: { id: string; url: string };
  };
  const payload = initialBody.data ?? initialBody;
  const initialServers = payload.servers ?? [];
  expect(Array.isArray(initialServers)).toBe(true);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => pageErrors.push(err.message));

  await openInstalledStudio(page, '/p/agent');
  await page.getByRole('button', { name: 'Agent settings' }).click();
  await expect(page.getByRole('heading', { name: 'Agent settings' })).toBeVisible();
  await page.getByRole('tab', { name: 'MCP servers' }).click();
  await expect(page.getByRole('heading', { name: 'MCP servers' })).toBeVisible();

  // If the server exposes built-in metadata and kb-labs is not yet enabled,
  // verify Connect built-in KB Labs MCP routes through confirmation and Cancel saves nothing.
  const connectButton = page.getByRole('button', { name: 'Connect built-in KB Labs MCP' });
  if (payload.builtin && !initialServers.some(s => s.id === 'kb-labs' && s.enabled)) {
    await expect(connectButton).toBeVisible();
    expect(payload.builtin.id).toBe('kb-labs');
    expect(payload.builtin.url).toContain(`/api/v1/projects/${encodeURIComponent(projectId)}/mcp`);
    await connectButton.click();
    await expect(page.getByText('Enable this server for agent use?')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
  }

  // Visiting settings and cancelling activation must never silently create or modify servers.
  const afterRes = await request.get(mcpServersUrl(projectId));
  expect(afterRes.status()).toBe(200);
  const afterBody = await afterRes.json() as {
    data?: { servers?: Array<{ id: string; enabled: boolean }> };
    servers?: Array<{ id: string; enabled: boolean }>;
  };
  const afterServers = (afterBody.data ?? afterBody).servers ?? [];
  expect(afterServers).toEqual(initialServers);

  expect(pageErrors, 'Studio MCP settings must not emit uncaught page errors').toEqual([]);
  expect(consoleErrors, 'Studio MCP settings must not emit console errors').toEqual([]);
});

test('live agents MCP test endpoint preserves allowlist contract without secret exposure @S-374.6', async ({ request }) => {
  const projectId = requireActiveProjectId();
  await connectToInstalledStudio(request);

  const listRes = await request.get(mcpServersUrl(projectId));
  expect(listRes.status()).toBe(200);
  const listBody = await listRes.json() as {
    data?: { servers?: Array<{ id: string; enabled: boolean; allowedTools: string[] }> };
    servers?: Array<{ id: string; enabled: boolean; allowedTools: string[] }>;
  };
  const servers = (listBody.data ?? listBody).servers ?? [];

  // When a live large-catalog MCP server URL is configured, probe it through the real test route.
  const liveMcpUrl = process.env.KB_LIVE_LARGE_MCP_URL;
  if (liveMcpUrl) {
    const testUrl = `${GATEWAY.replace(/\/+$/, '')}${projectServicePath(projectId, 'rest', 'plugins/agents/settings/mcp/test')}`;
    const testRes = await request.post(testUrl, {
      data: {
        config: {
          id: 'live-probe',
          name: 'Live probe',
          transport: 'http',
          url: liveMcpUrl,
          enabled: false,
          allowedTools: [],
        },
      },
    });
    expect(testRes.status(), 'POST /plugins/agents/settings/mcp/test must succeed against live MCP').toBe(200);
    const body = await testRes.json() as {
      data?: { discovery?: { tools?: unknown[] } };
      discovery?: { tools?: unknown[] };
    };
    const tools = (body.data ?? body).discovery?.tools ?? [];
    expect(tools.length, 'Live large-catalog MCP server must expose >32 tools').toBeGreaterThan(32);

    // Testing a draft config must never persist it.
    const verifyRes = await request.get(mcpServersUrl(projectId));
    expect(verifyRes.status()).toBe(200);
    const verifyBody = await verifyRes.json() as {
      data?: { servers?: Array<{ id: string }> };
      servers?: Array<{ id: string }>;
    };
    expect((verifyBody.data ?? verifyBody).servers ?? []).toEqual(servers);
  } else {
    // Verify the live endpoint rejects malformed test requests without mutating saved servers.
    const testUrl = `${GATEWAY.replace(/\/+$/, '')}${projectServicePath(projectId, 'rest', 'plugins/agents/settings/mcp/test')}`;
    const badRes = await request.post(testUrl, { data: {} });
    expect(badRes.ok(), 'Empty MCP test payload must fail loudly').toBe(false);
    const verifyRes = await request.get(mcpServersUrl(projectId));
    expect(verifyRes.status()).toBe(200);
    const verifyBody = await verifyRes.json() as {
      data?: { servers?: Array<{ id: string; enabled: boolean; allowedTools: string[] }> };
      servers?: Array<{ id: string; enabled: boolean; allowedTools: string[] }>;
    };
    expect((verifyBody.data ?? verifyBody).servers ?? []).toEqual(servers);
  }
});
