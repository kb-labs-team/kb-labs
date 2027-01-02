import { test, expect, type APIRequestContext } from '@playwright/test';
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js';
import { connectToInstalledStudio, openInstalledStudio, readStudioRegistry } from '../../installed-studio';

function requireActiveProjectId(): string {
  const projectId = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID;
  expect(projectId, 'Live Agents MCP verification requires KB_STUDIO_PROJECT_ID or KB_PROJECT_ID').toBeTruthy();
  return projectId!;
}

function mcpServersUrl(projectId: string): string {
  return `${GATEWAY.replace(/\/+$/, '')}/api/v1/platform/mcp/servers?scope=project&projectId=${encodeURIComponent(projectId)}`;
}

const enabled = process.env.KB_LIVE_AGENTS_MCP_JOURNEY === '1';

test.beforeEach(async ({ request }, testInfo) => {
  if (testInfo.title.includes('@S-413.2')) {
    return;
  }
  test.skip(!enabled, 'Enabled by KB_LIVE_AGENTS_MCP_JOURNEY=1 when @kb-labs/agents is installed');
  const plugins = await readStudioRegistry(request);
  const hasAgents = plugins.some(p => p.pluginId === '@kb-labs/agents' || p.pluginId === 'agents');
  expect(hasAgents, 'Expected @kb-labs/agents to be installed in the live Studio registry (no silent skip)').toBe(true);
});

test('live agents MCP settings load cleanly without auto-connecting or leaking secrets @S-374.9', async ({ page, request }) => {
  const projectId = requireActiveProjectId();
  await connectToInstalledStudio(request);

  // Verify the real mounted platform MCP route (no page.route mocks).
  const initialRes = await request.get(mcpServersUrl(projectId));
  expect(initialRes.status(), 'GET /api/v1/platform/mcp/servers must succeed').toBe(200);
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

  await openInstalledStudio(page, '/admin/platform/mcp?scope=project');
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
    const testUrl = `${GATEWAY.replace(/\/+$/, '')}/api/v1/platform/mcp/test`;
    const testRes = await request.post(testUrl, {
      data: {
        scope: 'project',
        projectId,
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
    expect(testRes.status(), 'POST /api/v1/platform/mcp/test must succeed against live MCP').toBe(200);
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
    const testUrl = `${GATEWAY.replace(/\/+$/, '')}/api/v1/platform/mcp/test`;
    const badRes = await request.post(testUrl, { data: { scope: 'project', projectId } });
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

test('built-in MCP discovers a project log summary and returns bounded metadata @S-374.15 @S-374.11 @S-374.13', async ({ request }) => {
  const projectId = requireActiveProjectId();
  await connectToInstalledStudio(request);
  const servers = await request.get(mcpServersUrl(projectId));
  expect(servers.status()).toBe(200);
  const body = await servers.json();
  const { builtin } = body.data ?? body;
  expect(builtin.url).toContain(`/api/v1/projects/${encodeURIComponent(projectId)}/mcp`);
  const testUrl = `${GATEWAY.replace(/\/+$/, '')}/api/v1/platform/mcp/test`;
  const result = await request.post(testUrl, { data: {
    scope: 'project', projectId, config: { ...builtin, enabled: false, allowedTools: [] },
  } });
  expect(result.status()).toBe(200);
  const discovery = await result.json();
  const name = 'kb-labs__logs_summary';
  expect((discovery.data ?? discovery).discovery.tools).toContainEqual(expect.objectContaining({ name }));

  const now = Date.now();
  const args = { from: new Date(now - 60_000).toISOString(), to: new Date(now).toISOString() };
  const response = await request.post(`${GATEWAY.replace(/\/+$/, '')}/api/v1/projects/${encodeURIComponent(projectId)}/mcp`, {
    headers: { accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  expect(response.status()).toBe(200);
  const raw = await response.text();
  const message = raw.split(/\r?\n/).find(line => line.startsWith('data:'));
  const payload = JSON.parse(message ? message.slice(5) : raw);
  expect(payload.result.structuredContent).toMatchObject({
    ok: true, data: { ...args, complete: expect.any(Boolean), errorSources: expect.any(Array), counts: { warn: expect.any(Number), error: expect.any(Number) } },
  });
  expect(payload.result.structuredContent.data.example ?? {}).not.toHaveProperty('message');
});

async function withScaffoldPreview(
  request: APIRequestContext,
  check: (preview: (args: Record<string, unknown>) => Promise<{
    isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown;
  }>) => Promise<void>,
) {
  await connectToInstalledStudio(request);
  const projectId = requireActiveProjectId();
  const base = new URL(GATEWAY);
  const url = new URL('/api/v1/projects/' + encodeURIComponent(projectId) + '/mcp', base);
  let grant: { token: string; tokenRecord: { tokenId: string } } | undefined;
  if (process.env.KB_ACCESS_MODE !== 'secured') {
    expect(['localhost', '127.0.0.1', '[::1]']).toContain(base.hostname);
    // Keep the short-lived local grant out of Playwright traces.
    const created = await fetch(new URL('/auth/tokens', base), {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Journey scaffold preview', purpose: 'mcp', expiresInDays: 1,
        allowedProjectIds: [projectId], allowedPermissions: ['projects:read'] }),
    });
    expect(created.status).toBe(201);
    const receipt = await created.json();
    grant = receipt.data ?? receipt;
  }
  try {
    await check(async args => {
      const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
      const data = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'kb-labs__scaffold_preview', arguments: { name: 'ops-board', ...args },
      } };
      const response = grant
        ? await fetch(url, { method: 'POST', redirect: 'error', body: JSON.stringify(data),
          headers: { ...headers, authorization: 'Bearer ' + grant.token } })
        : await request.post(url.href, { headers, data });
      expect(typeof response.status === 'number' ? response.status : response.status()).toBe(200);
      const raw = await response.text();
      const message = raw.split(/\r?\n/).find(line => line.startsWith('data:'));
      return JSON.parse(message ? message.slice(5) : raw).result;
    });
  } finally {
    if (grant) {
      const revoked = await fetch(new URL('/auth/tokens/' + encodeURIComponent(grant.tokenRecord.tokenId) + '/revoke', base),
        { method: 'POST', redirect: 'error' });
      expect(revoked.ok).toBe(true);
    }
  }
}

test('scaffold preview returns a dry run and actual Studio wiring @S-003.13', async ({ request }) => {
  await withScaffoldPreview(request, async preview => {
    const result = await preview({ name: 'approvals', blocks: ['base', 'cli', 'studio'] });
    expect(result.structuredContent).toMatchObject({
      ok: true, data: {
        command: expect.stringContaining('--dry-run'),
        files: expect.arrayContaining(['src/studio/pages/OverviewPage.tsx']),
        cliCommands: expect.arrayContaining(['approvals ping']),
        studioPages: [expect.objectContaining({ route: '/p/approvals', entry: './OverviewPage' })],
      },
    });
  });
});

async function workflowDefinition(request: APIRequestContext, id: string) {
  await connectToInstalledStudio(request);
  const response = await request.post(`${GATEWAY.replace(/\/+$/, '')}/api/v1/projects/${encodeURIComponent(requireActiveProjectId())}/mcp`, {
    headers: { accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
      name: 'workflow__workflow_defs_view', arguments: { id, json: true },
    } },
  });
  expect(response.status()).toBe(200);
  const raw = await response.text();
  const message = raw.split(/\r?\n/).find(line => line.startsWith('data:'));
  const envelope = JSON.parse(message ? message.slice(5) : raw).result.structuredContent;
  expect(envelope.ok).toBe(true);
  const definition = JSON.parse(envelope.data);
  return definition;
}

test('dependent workflow hides commands and stops on workspace patch failure @S-045.14', async ({ request }) => {
  const id = process.env.KB_STUDIO_PATCH_WORKFLOW_ID;
  test.skip(!id, 'Requires the check → test fixture with optional lint and a workspace patch requesting continuation');
  const definition = await workflowDefinition(request, id!);
  expect(definition).toMatchObject({ ok: true, data: { id, execution: {
    implementation: {
      worker: 'services/workflow/daemon/src/worker.ts',
      coordinator: 'services/workflow/engine/src/run-coordinator.ts',
    },
    truncated: false,
  } } });
  expect(definition.data.execution.jobs).toEqual([
    { id: 'check', runsOn: 'local', needs: [], steps: [
      { name: 'lint', uses: 'builtin:shell', continueOnError: true },
      { name: 'patch', uses: 'builtin:workspace-patch', continueOnError: false },
    ] },
    { id: 'test', runsOn: 'local', needs: ['check'], steps: [
      { name: 'test', uses: 'builtin:shell', continueOnError: false },
    ] },
  ]);
});

test('healthcheck exposes the effective failure policy through project MCP @S-045.15', async ({ request }) => {
  test.skip(process.env.KB_STUDIO_WORKFLOW_ID !== 'healthcheck', 'Requires the standard healthcheck fixture');
  const definition = await workflowDefinition(request, 'healthcheck');
  expect(definition).toMatchObject({ ok: true, data: { id: 'healthcheck', execution: {
    implementation: {
      worker: 'services/workflow/daemon/src/worker.ts',
      coordinator: 'services/workflow/engine/src/run-coordinator.ts',
    },
    truncated: false,
  } } });
  expect(definition.data.execution.jobs).toEqual([{
    id: 'check', runsOn: 'local', needs: [],
    steps: ['Install dependencies', 'Build', 'Lint', 'Test'].map(name => ({
      name, uses: 'builtin:shell', continueOnError: name === 'Lint',
    })),
  }]);
});

test('project log summaries respect scoped grants and revocation @S-374.16', async ({ request }) => {
  const projectId = requireActiveProjectId();
  await connectToInstalledStudio(request);
  test.skip(process.env.KB_ACCESS_MODE === 'secured', 'S-374.16 exercises local MCP tokens');
  const base = new URL(GATEWAY);
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(base.hostname);
  const endpoint = new URL('/api/v1/projects/' + encodeURIComponent(projectId) + '/mcp', base);
  const name = 'kb-labs__logs_summary';
  const now = Date.now();
  const args = { from: new Date(now - 60000).toISOString(), to: new Date(now).toISOString() };
  // Keep the ephemeral local token outside Playwright trace attachments.
  for (const granted of [false, true]) {
    const created = await fetch(new URL('/auth/tokens', base), {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Journey log summary', purpose: 'mcp', expiresInDays: 1,
        allowedProjectIds: [projectId], allowedPermissions: granted
          ? ['projects:read', 'project-log-summary:read'] : ['projects:read'] }),
    });
    expect(created.status).toBe(201);
    const receipt = await created.json();
    const { token, tokenRecord } = receipt.data ?? receipt;
    const rpc = (method: string) => fetch(endpoint, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method,
        ...(method === 'tools/call' ? { params: { name, arguments: args } } : {}) }),
    });
    const read = async (method: string) => {
      const response = await rpc(method);
      expect(response.status).toBe(200);
      const raw = await response.text();
      return JSON.parse(raw.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5) ?? raw).result;
    };
    try {
      const list = await read('tools/list');
      expect(list.tools.some((tool: { name: string }) => tool.name === name)).toBe(granted);
      const result = await read('tools/call');
      if (granted) {
        expect(result.structuredContent).toMatchObject({ ok: true, data: { ...args, counts: { error: expect.any(Number) } } });
        expect(result.structuredContent.data.example ?? {}).not.toHaveProperty('message');
      } else {
        expect(result.structuredContent).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
      }
    } finally {
      const revoked = await fetch(new URL('/auth/tokens/' + encodeURIComponent(tokenRecord.tokenId) + '/revoke', base),
        { method: 'POST', redirect: 'error' });
      expect(revoked.ok).toBe(true);
    }
    const after = await rpc('tools/call');
    await after.body?.cancel();
    expect(after.status).toBe(401);
  }
});

test('workflow MCP returns compact evidence and the full page on demand @S-374.20', async () => {
  const workflow = process.env.KB_TEST_FAILED_WORKFLOW;
  test.skip(!workflow || process.env.KB_ACCESS_MODE !== 'local', 'Requires an isolated local project with a failed workflow run');
  const projectId = requireActiveProjectId();
  const base = new URL(GATEWAY);
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(base.hostname);
  const endpoint = new URL('/api/v1/projects/' + encodeURIComponent(projectId) + '/mcp', base);
  const created = await fetch(new URL('/auth/tokens', base), {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Journey workflow evidence', purpose: 'mcp', expiresInDays: 1,
      allowedProjectIds: [projectId], allowedPermissions: ['projects:read', 'workflows:read'] }),
  });
  expect(created.status).toBe(201);
  const receipt = await created.json();
  const { token, tokenRecord } = receipt.data ?? receipt;
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(response.status).toBe(200);
    const raw = await response.text();
    const result = JSON.parse(raw.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5) ?? raw).result;
    expect(result.structuredContent.ok).toBe(true);
    const page = JSON.parse(result.structuredContent.data);
    expect(page.ok).toBe(true);
    return page.data;
  };
  try {
    const name = 'workflow__workflow_runs_list';
    const args = { workflow, status: 'failed', limit: 1 };
    const compact = await call(name, args);
    const original = await call(name, { ...args, full: true });
    const run = original.runs[0];
    expect(compact.runs[0]).toMatchObject({ id: run.id, status: 'failed', startedAt: run.startedAt });
    expect(compact.runs[0]).not.toHaveProperty('metadata');
    expect(compact.runs[0]).not.toHaveProperty('trigger');
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(original).length);
    const logsName = 'workflow__workflow_runs_logs';
    const logs = await call(logsName, { 'run-id': run.id });
    const full = await call(logsName, { 'run-id': run.id, full: true });
    expect(full.logs.length).toBeGreaterThan(0);
    expect(logs.logs.length + logs.omitted).toBe(full.logs.length);
    if (logs.omitted) expect(logs.partial).toBe(true);
    for (const log of logs.logs) {
      expect(full.logs.some((entry: { message: string }) => entry.message === log.message)).toBe(true);
      expect(log).not.toHaveProperty('context');
    }
  } finally {
    const revoked = await fetch(new URL('/auth/tokens/' + encodeURIComponent(tokenRecord.tokenId) + '/revoke', base),
      { method: 'POST', redirect: 'error' });
    expect(revoked.ok).toBe(true);
  }
});

test('scaffold preview explains invalid generator arguments and accepts valid layouts @S-003.14', async ({ request }) => {
  await withScaffoldPreview(request, async preview => {
    const scope = await preview({ scope: 'plugin' });
    expect(scope.isError).toBe(true);
    expect(scope.content[0].text).toContain('@acme');
    const blocks = await preview({ blocks: ['cli', 'studio-page'] });
    expect(blocks.isError).toBe(true);
    expect(blocks.content[0].text).toMatch(/\bstudio\b/);
    expect(blocks.content[0].text).not.toContain('KB_RUNTIME_UNEXPECTED');
    for (const mode of ['standalone', 'in-workspace']) {
      const valid = await preview({ mode, scope: '@plugin', blocks: ['cli', 'studio'] });
      expect(valid.structuredContent).toMatchObject({
        ok: true, data: { command: expect.stringContaining('--dry-run'), files: expect.arrayContaining(['src/manifest.ts']) },
      });
    }
  });
});

test.describe('Studio Shell External MCP Connect', () => {
  test('external agent connect tab switches clients, enforces shared/isolated token mint without persistence, and guards local CLI routes @S-413.2', async ({ page, request }) => {
    await connectToInstalledStudio(request);
    const gatewayBase = GATEWAY.replace(/\/+$/, '');
    let projectId = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID;
    if (!projectId) {
      const projRes = await request.get(`${gatewayBase}/api/v1/projects`);
      expect(projRes.ok(), 'Listing projects must succeed when KB_STUDIO_PROJECT_ID is unset').toBe(true);
      const projBody = await projRes.json() as {
        data?: Array<{ id: string }> | { projects?: Array<{ id: string }> };
        projects?: Array<{ id: string }>;
      };
      const list = Array.isArray(projBody.data)
        ? projBody.data
        : (projBody.data?.projects ?? projBody.projects ?? []);
      expect(list.length, 'Expected at least one registered project').toBeGreaterThan(0);
      projectId = list[0]!.id;
    }
    const uniqueTokenName = `e2e-mcp-connect-${Date.now()}`;

    // Probe host-owned local CLI clients route directly when in local mode.
    if (process.env.KB_ACCESS_MODE !== 'secured') {
      const okRes = await request.get(`${gatewayBase}/api/v1/platform/mcp/clients?projectId=${encodeURIComponent(projectId)}&tokenMode=shared`);
      expect(okRes.status()).toBe(200);
      const fwdRes = await request.get(`${gatewayBase}/api/v1/platform/mcp/clients?projectId=${encodeURIComponent(projectId)}&tokenMode=shared`, {
        headers: { 'x-forwarded-for': '10.0.0.1' },
      });
      expect(fwdRes.status()).toBe(403);
    }

    let mintedTokenId: string | undefined;
    let mintedTokenValue: string | undefined;
    try {
      await openInstalledStudio(page, '/account/connections?tab=connect');
      await expect(page.getByText('External coding agent setup')).toBeVisible();

      await page.getByText('AGY', { exact: true }).click();
      await expect(page.getByText('~/.gemini/config/mcp_config.json').first()).toBeVisible();

      await page.getByText('Codex CLI', { exact: true }).click();
      await expect(page.getByText('~/.codex/config.toml').first()).toBeVisible();

      await page.getByText('Cursor', { exact: true }).click();
      await expect(page.getByText('.cursor/mcp.json').first()).toBeVisible();

      await page.getByText('This project', { exact: true }).click();
      await expect(page.getByText(/Project-isolated MCP token/i)).toBeVisible();
      await page.getByText('Shared', { exact: true }).click();
      await expect(page.getByText(/Shared MCP token/i)).toBeVisible();

      await page.getByLabel('Token name').fill(uniqueTokenName);
      await page.getByText('Full access', { exact: true }).click();

      // Capture tokenId immediately from the creation response so `finally` always revokes it.
      const tokenRespPromise = page.waitForResponse(
        r => /\/auth\/tokens$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Create MCP token' }).click();
      const tokenResp = await tokenRespPromise;
      expect(tokenResp.ok(), 'POST /auth/tokens must succeed').toBe(true);
      const tokenPayload = await tokenResp.json() as {
        token?: string;
        tokenRecord?: { tokenId?: string };
        data?: { token?: string; tokenRecord?: { tokenId?: string } };
      };
      mintedTokenId = tokenPayload.data?.tokenRecord?.tokenId ?? tokenPayload.tokenRecord?.tokenId;
      mintedTokenValue = tokenPayload.data?.token ?? tokenPayload.token;
      expect(mintedTokenId, 'Creation response must include tokenRecord.tokenId for cleanup').toBeTruthy();
      expect(mintedTokenValue, 'Creation response must reveal token once').toBeTruthy();

      await expect(page.getByText(/export KB_MCP_TOKEN=/)).toBeVisible();

      // Verify backend persistence on /auth/tokens.
      let listRes = await request.get(`${gatewayBase}/auth/tokens`);
      if (!(listRes.headers()['content-type'] ?? '').includes('application/json')) {
        listRes = await request.get(`${gatewayBase}/api/auth/tokens`);
      }
      expect(listRes.ok(), 'Listing /auth/tokens must succeed to confirm minted token persistence').toBe(true);
      const listBody = await listRes.json() as {
        data?: { tokens?: Array<{ tokenId: string; name: string; allowedProjectIds: string[] | null; purpose?: string }> };
        tokens?: Array<{ tokenId: string; name: string; allowedProjectIds: string[] | null; purpose?: string }>;
      };
      const tokens = listBody.data?.tokens ?? listBody.tokens ?? [];
      const minted = tokens.find(t => t.tokenId === mintedTokenId);
      expect(minted, 'Minted shared MCP token must persist on backend').toBeTruthy();
      expect(minted!.allowedProjectIds).toBeNull();
      expect(minted!.purpose).toBe('mcp');

      // Reloading must NOT persist the revealed secret in DOM, localStorage, or sessionStorage.
      await page.reload();
      await expect(page.getByText('External coding agent setup')).toBeVisible();
      await expect(page.getByText(/export KB_MCP_TOKEN=/)).toHaveCount(0);
      const storageLeak = await page.evaluate((secret) => ({
        inLocal: Object.entries(localStorage).some(([k, v]) => k.includes(secret) || v.includes(secret)),
        inSession: Object.entries(sessionStorage).some(([k, v]) => k.includes(secret) || v.includes(secret)),
      }), mintedTokenValue!);
      expect(storageLeak, 'Minted secret must never be persisted in browser storage').toEqual({
        inLocal: false,
        inSession: false,
      });
    } finally {
      if (mintedTokenId) {
        const gatewayHost = new URL(gatewayBase).hostname;
        const csrfCookie = (await request.storageState()).cookies.find(
          c => c.name === 'kb_csrf' && (gatewayHost === c.domain.replace(/^\./, '') || gatewayHost.endsWith(`.${c.domain.replace(/^\./, '')}`)),
        );
        const revokeHeaders = csrfCookie?.value ? { 'X-CSRF-Token': csrfCookie.value } : undefined;
        let revokeRes = await request.post(
          `${gatewayBase}/auth/tokens/${encodeURIComponent(mintedTokenId)}/revoke`,
          revokeHeaders ? { headers: revokeHeaders } : undefined,
        );
        if (!(revokeRes.headers()['content-type'] ?? '').includes('application/json')) {
          revokeRes = await request.post(
            `${gatewayBase}/api/auth/tokens/${encodeURIComponent(mintedTokenId)}/revoke`,
            revokeHeaders ? { headers: revokeHeaders } : undefined,
          );
        }
        expect(revokeRes.ok(), `Revoke minted MCP token failed with HTTP ${revokeRes.status()}`).toBe(true);
      }
    }
  });
});
