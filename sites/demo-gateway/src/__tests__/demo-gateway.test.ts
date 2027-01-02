import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeUxSuccessResult } from '@kb-labs/studio-data-client';
import {
  DEMO_INSTALL_COMMAND,
  DEMO_PLUGIN_ID,
  DEMO_PLUGIN_VERSION,
  DEMO_PROJECT_ID,
  DEMO_SESSION_COOKIE,
  DemoSessionManager,
  MAX_BODY_BYTES,
  createDemoGatewayServer,
  createUxError,
  renderDemoBarScript,
  resolveClientIp,
  type DemoGatewayServerHandle,
  type DemoSnapshot,
  type DemoStudioRegistryV2,
  type DemoWorkflowEvent,
  type DemoWorkflowRun,
} from '../index.js';

interface TestClient {
  baseUrl: string;
  cookie?: string;
  request: (path: string, init?: RequestInit) => Promise<{
    res: Response;
    status: number;
    json: () => Promise<Record<string, unknown>>;
    text: () => Promise<string>;
  }>;
}

function createClient(baseUrl: string): TestClient {
  const client: TestClient = {
    baseUrl,
    cookie: undefined,
    async request(path, init = {}) {
      const headers = new Headers(init.headers);
      if (client.cookie) {
        headers.set('cookie', client.cookie);
      }
      if (init.body && !headers.has('content-type')) {
        headers.set('content-type', 'application/json');
      }
      const res = await fetch(`${baseUrl}${path}`, {
        ...init,
        headers,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie && setCookie.includes(`${DEMO_SESSION_COOKIE}=`)) {
        client.cookie = setCookie.split(';')[0]!;
      }
      return {
        res,
        status: res.status,
        json: async () => (await res.json()) as Record<string, unknown>,
        text: async () => await res.text(),
      };
    },
  };
  return client;
}

async function readSseEventsUntil(
  url: string,
  cookie: string | undefined,
  predicate: (events: Array<{ event: string; data: Record<string, unknown> }>) => boolean,
  timeoutMs = 2000,
): Promise<Array<{ event: string; data: Record<string, unknown> }>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  try {
    const res = await fetch(url, {
      headers: cookie ? { cookie } : undefined,
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf('\n\n');
      while (sep !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        sep = buffer.indexOf('\n\n');

        let eventName = 'message';
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) {
            eventName = line.slice('event:'.length).trim();
          } else if (line.startsWith('data:')) {
            dataLine += line.slice('data:'.length).trim();
          }
        }
        if (dataLine) {
          events.push({ event: eventName, data: JSON.parse(dataLine) as Record<string, unknown> });
          if (predicate(events)) {
            controller.abort();
            return events;
          }
        }
      }
    }
    return events;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return events;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

describe('DemoSessionManager LRU and TTL', () => {
  it('evicts the least-recently-used session when capacity is exceeded', () => {
    let clock = 1000;
    const manager = new DemoSessionManager({ maxSessions: 2, ttlMs: 10_000, now: () => clock });

    const s1 = manager.getOrCreate();
    clock += 10;
    const s2 = manager.getOrCreate();
    clock += 10;
    // Touch s1 so s2 becomes LRU
    expect(manager.getOrCreate(s1.sessionId).isNew).toBe(false);
    clock += 10;
    const s3 = manager.getOrCreate();

    expect(manager.size).toBe(2);
    expect(manager.has(s1.sessionId)).toBe(true);
    expect(manager.has(s2.sessionId)).toBe(false);
    expect(manager.has(s3.sessionId)).toBe(true);

    // Advance past TTL
    clock += 20_000;
    expect(manager.has(s1.sessionId)).toBe(false);
    expect(manager.size).toBe(0);
    manager.close();
  });
});

describe('@kb-labs/demo-gateway HTTP and SSE', () => {
  let handle: DemoGatewayServerHandle;
  let baseUrl: string;

  beforeEach(async () => {
    handle = createDemoGatewayServer({ sseHeartbeatMs: 500 });
    await new Promise<void>((resolve) => {
      handle.server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = handle.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await handle.close();
  });

  it('serves /health and canonical UX envelopes decoded by studio-data-client', async () => {
    const client = createClient(baseUrl);
    const health = await client.request('/health');
    expect(health.status).toBe(200);
    const healthData = decodeUxSuccessResult<{ status: string; simulated: boolean }>(await health.json());
    expect(healthData).toMatchObject({ status: 'ok', simulated: true });

    const projects = await client.request('/api/v1/projects');
    expect(projects.status).toBe(200);
    const list = decodeUxSuccessResult<Array<{ id: string; name: string }>>(await projects.json());
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(DEMO_PROJECT_ID);

    const authMe = await client.request('/auth/me');
    expect(authMe.status).toBe(200);
    expect(await authMe.json()).toMatchObject({ email: 'demo@kblabs.dev', tenantId: 'ten_demo' });

    const perms = await client.request('/api/auth/permissions');
    expect(perms.status).toBe(200);
    const permsJson = await perms.json();
    expect(Array.isArray(permsJson.permissions)).toBe(true);
    expect(permsJson.permissions).toContain('@kb-labs/review');
  });

  it('sets HttpOnly SameSite=Lax session cookie (Secure behind HTTPS) and isolates sessions', async () => {
    const clientA = createClient(baseUrl);
    const clientB = createClient(baseUrl);

    const firstA = await clientA.request('/demo/state', {
      headers: { 'x-forwarded-proto': 'https' },
    });
    const setCookieA = firstA.res.headers.get('set-cookie') ?? '';
    expect(setCookieA).toContain(`${DEMO_SESSION_COOKIE}=`);
    expect(setCookieA).toContain('HttpOnly');
    expect(setCookieA).toContain('SameSite=Lax');
    expect(setCookieA).toContain('Path=/');
    expect(setCookieA).toContain('Secure');

    await clientA.request('/auth/tokens', {
      method: 'POST',
      body: JSON.stringify({
        name: 'session-a-token',
        allowedPermissions: ['@kb-labs/mind'],
      }),
    });

    const listA = await (await clientA.request('/auth/tokens')).json();
    const listB = await (await clientB.request('/auth/tokens')).json();
    expect((listA.tokens as unknown[]).length).toBe(1);
    expect((listB.tokens as unknown[]).length).toBe(0);
  });

  it('validates canonical error envelope format', () => {
    const err = createUxError('KB_AUTH_FORBIDDEN', {
      details: { permission: 'plugins:deploy' },
      cause: 'Scope mismatch',
    });
    expect(err).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        area: 'auth',
        stage: 'run',
        severity: 'error',
        retryable: false,
        details: { permission: 'plugins:deploy' },
        cause: 'Scope mismatch',
      },
    });
  });

  // case: S-412.1
  it('completes Case 1 (plugin-builder) with SSE registry update and sanitized kb.share-package/1', async () => {
    const client = createClient(baseUrl);

    // Before approval, plugin must not appear in registry
    const initialReg = decodeUxSuccessResult<DemoStudioRegistryV2>(
      await (await client.request(`/api/v1/projects/${DEMO_PROJECT_ID}/rest/studio/registry`)).json(),
    );
    expect(initialReg.schema).toBe('kb.studio/2');
    expect(initialReg.plugins).toHaveLength(0);

    // Draft kb.plugin/3 manifest
    const draftRes = await client.request('/demo/cases/plugin-builder/draft', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'Build Jira/Release Summary plugin JIRA_TOKEN=secret_should_strip' }),
    });
    expect(draftRes.status).toBe(200);
    const draft = decodeUxSuccessResult<{
      schema: string;
      id: string;
      permissions: { network: { fetch: string[] }; env: string[] };
      secretBoundary: { withheldFromPrompt: string[]; rawPromptContainsSecret: boolean };
      promptSummary: string;
    }>(await draftRes.json());
    expect(draft.schema).toBe('kb.plugin/3');
    expect(draft.id).toBe(DEMO_PLUGIN_ID);
    expect(draft.permissions.network.fetch).toContain('api.atlassian.com');
    expect(draft.permissions.env).toContain('JIRA_TOKEN');
    expect(draft.secretBoundary.withheldFromPrompt).toContain('JIRA_TOKEN');
    expect(draft.secretBoundary.rawPromptContainsSecret).toBe(false);
    expect(draft.promptSummary).not.toContain('secret_should_strip');

    // Subscribe to SSE registry stream
    const ssePromise = readSseEventsUntil(
      `${baseUrl}/api/v1/events/registry`,
      client.cookie,
      (evts) => evts.some((e) => e.data.type === 'registry.updated'),
    );

    // Give stream a tick to connect
    await new Promise((r) => setTimeout(r, 40));

    const approveRes = await client.request('/demo/cases/plugin-builder/approve', {
      method: 'POST',
      body: '{}',
    });
    expect(approveRes.status).toBe(200);
    const approved = decodeUxSuccessResult<{
      registry: DemoStudioRegistryV2;
      shareSpec: Record<string, unknown>;
      installCommand: string;
    }>(await approveRes.json());

    expect(approved.registry.rev).toBe(initialReg.rev + 1);
    expect(approved.registry.plugins.some((p) => p.pluginId === DEMO_PLUGIN_ID)).toBe(true);
    expect(approved.installCommand).toBe(DEMO_INSTALL_COMMAND);
    expect(Object.keys(approved.shareSpec).sort()).toEqual([
      'capabilities',
      'id',
      'kind',
      'schema',
      'scope',
      'version',
    ]);
    expect(approved.shareSpec.schema).toBe('kb.share-package/1');
    expect(approved.shareSpec.version).toBe(DEMO_PLUGIN_VERSION);

    const sseEvents = await ssePromise;
    expect(sseEvents.some((e) => e.event === 'registry' && e.data.type === 'registry.updated')).toBe(true);
  });

  // case: S-412.2
  it('completes Case 2 (scoped-pat): wildcard rejection, allow 200, deny 403 KB_AUTH_FORBIDDEN, revoke', async () => {
    const client = createClient(baseUrl);

    // Reject wildcard permission
    const wildcardRes = await client.request('/auth/tokens', {
      method: 'POST',
      body: JSON.stringify({
        name: 'bad-wildcard',
        allowedPermissions: ['*'],
      }),
    });
    expect(wildcardRes.status).toBe(400);
    const wildcardBody = await wildcardRes.json();
    expect((wildcardBody.error as Record<string, unknown>).code).toBe('KB_RUNTIME_INPUT_INVALID');

    // Create scoped PAT
    const createRes = await client.request('/api/auth/tokens', {
      method: 'POST',
      body: JSON.stringify({
        name: 'agent-review',
        allowedProjectIds: [DEMO_PROJECT_ID],
        allowedPermissions: ['@kb-labs/mind', '@kb-labs/review'],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      token: string;
      tokenRecord: { id: string; maskedToken: string; allowedPermissions: string[] };
    };
    expect(created.token.startsWith('kbl_pat_demo_')).toBe(true);
    expect(created.tokenRecord.maskedToken).not.toBe(created.token);

    // Allowed call returns 200
    const allowRes = await client.request('/demo/cases/scoped-pat/invoke', {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}` },
      body: JSON.stringify({ permission: '@kb-labs/review', action: 'review.run' }),
    });
    expect(allowRes.status).toBe(200);
    const allowData = decodeUxSuccessResult<{ allowed: boolean; auditEntry: { decision: string } }>(
      await allowRes.json(),
    );
    expect(allowData.allowed).toBe(true);
    expect(allowData.auditEntry.decision).toBe('allow');

    // Out-of-scope call returns 403 KB_AUTH_FORBIDDEN
    const denyRes = await client.request('/demo/cases/scoped-pat/invoke', {
      method: 'POST',
      body: JSON.stringify({ tokenId: created.tokenRecord.id, permission: 'plugins:deploy', action: 'plugins.deploy' }),
    });
    expect(denyRes.status).toBe(403);
    const denyJson = await denyRes.json();
    expect(denyJson).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'plugins:deploy' },
      },
    });

    // Verify audit stream recorded both decisions
    const logs = decodeUxSuccessResult<{ auditLog: Array<{ decision: string; permission?: string }> }>(
      await (await client.request(`/api/v1/projects/${DEMO_PROJECT_ID}/rest/logs`)).json(),
    );
    expect(logs.auditLog.some((e) => e.decision === 'deny' && e.permission === 'plugins:deploy')).toBe(true);
    expect(logs.auditLog.some((e) => e.decision === 'allow' && e.permission === '@kb-labs/review')).toBe(true);

    // Revoke token and verify subsequent calls return 401
    const revokeRes = await client.request(`/auth/tokens/${created.tokenRecord.id}/revoke`, { method: 'POST' });
    expect(revokeRes.status).toBe(200);
    const afterRevoke = await client.request('/demo/cases/scoped-pat/invoke', {
      method: 'POST',
      body: JSON.stringify({ tokenId: created.tokenRecord.id, permission: '@kb-labs/review' }),
    });
    expect(afterRevoke.status).toBe(401);
  });

  // case: S-412.3
  it('completes Case 3 (gateway-app): creates app, invokes adapters, swaps providers with 0 code edits', async () => {
    const client = createClient(baseUrl);

    const appRes = await client.request('/auth/apps', {
      method: 'POST',
      body: JSON.stringify({
        name: 'demo-suite',
        permissions: { platform: { llm: true, vectorStore: true, analytics: true } },
      }),
    });
    expect(appRes.status).toBe(201);
    const created = decodeUxSuccessResult<{ app: { appId: string }; token: string }>(await appRes.json());
    expect(created.token.startsWith('kbl_app_demo_')).toBe(true);

    const adaptersRes = await client.request('/platform/v1/adapters');
    expect(adaptersRes.status).toBe(200);
    const adapters = decodeUxSuccessResult<{ adapters: Record<string, string[]> }>(await adaptersRes.json());
    expect(adapters.adapters.llm).toContain('complete');

    const chatRes = await client.request('/api/v1/llm/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(chatRes.status).toBe(200);
    const chatData = decodeUxSuccessResult<{ provider: string }>(await chatRes.json());
    expect(chatData.provider).toBe('openai');

    // Swap LLM -> anthropic and vectorStore -> qdrant
    const badSwap = await client.request('/api/v1/admin/platform/config', {
      method: 'POST',
      body: JSON.stringify({ slot: 'llm', provider: 'evil-provider' }),
    });
    expect(badSwap.status).toBe(400);

    const swapLlm = await client.request('/api/v1/admin/platform/config', {
      method: 'POST',
      body: JSON.stringify({ slot: 'llm', provider: 'anthropic' }),
    });
    expect(swapLlm.status).toBe(200);
    await client.request('/api/v1/admin/platform/config', {
      method: 'POST',
      body: JSON.stringify({ slot: 'vectorStore', provider: 'qdrant' }),
    });

    const cfg = decodeUxSuccessResult<{
      schema: string;
      adapters: { llm: string; vectorStore: string };
      services: Array<{ name: string; llmProvider: string; vectorProvider: string; codeDiffLines: number }>;
      codeDiffLines: number;
    }>(await (await client.request('/api/v1/admin/platform/config')).json());

    expect(cfg.schema).toBe('kb.platform.config/1');
    expect(cfg.adapters.llm).toBe('@kb-labs/adapters-anthropic');
    expect(cfg.adapters.vectorStore).toBe('@kb-labs/adapters-qdrant');
    expect(cfg.codeDiffLines).toBe(0);
    expect(cfg.services.map((s) => s.name)).toEqual(['support-bot', 'docs-search', 'release-metrics']);
    for (const svc of cfg.services) {
      expect(svc.llmProvider).toBe('anthropic');
      expect(svc.vectorProvider).toBe('qdrant');
      expect(svc.codeDiffLines).toBe(0);
    }

    const vecCall = decodeUxSuccessResult<{ provider: string }>(
      await (await client.request('/platform/v1/vectorStore/search', {
        method: 'POST',
        body: JSON.stringify({ args: ['demo query'] }),
      })).json(),
    );
    expect(vecCall.provider).toBe('qdrant');
  });

  // case: S-412.4
  it('completes Case 4 (release-gate) approve and reject paths with ordered SSE workflow.event stream', async () => {
    const client = createClient(baseUrl);

    // Approve path
    const startRes = await client.request(`/api/v1/projects/${DEMO_PROJECT_ID}/workflow/runs`, {
      method: 'POST',
      body: JSON.stringify({ targetBranch: 'main', version: '0.4.0' }),
    });
    expect(startRes.status).toBe(201);
    const started = decodeUxSuccessResult<{ run: DemoWorkflowRun }>(await startRes.json());
    expect(started.run.status).toBe('waiting_approval');

    const ssePromise = readSseEventsUntil(
      `${baseUrl}/api/v1/projects/${DEMO_PROJECT_ID}/workflow/runs/${started.run.id}/events`,
      client.cookie,
      (evts) => evts.some((e) => e.data.type === 'workflow.done'),
    );

    await new Promise((r) => setTimeout(r, 40));

    const resolveRes = await client.request(
      `/api/v1/projects/${DEMO_PROJECT_ID}/workflow/runs/${started.run.id}/approvals/resolve`,
      { method: 'POST', body: JSON.stringify({ action: 'approve' }) },
    );
    expect(resolveRes.status).toBe(200);
    const resolved = decodeUxSuccessResult<{ run: DemoWorkflowRun }>(await resolveRes.json());
    expect(resolved.run.status).toBe('success');
    expect(resolved.run.result?.publishExecuted).toBe(true);
    expect(resolved.run.result?.tokenCost.simulated).toBe(true);

    const events = (await ssePromise).map((e) => e.data as unknown as DemoWorkflowEvent);
    expect(events.map((e) => e.type)).toEqual([
      'run.started',
      'job.started',
      'step.started',
      'step.succeeded',
      'step.started',
      'step.succeeded',
      'step.waitingApproval',
      'step.succeeded',
      'step.started',
      'step.succeeded',
      'job.succeeded',
      'run.finished',
      'workflow.done',
    ]);

    // Reject path + alternate SSE alias
    const startReject = decodeUxSuccessResult<{ run: DemoWorkflowRun }>(
      await (await client.request(`/api/v1/projects/${DEMO_PROJECT_ID}/workflow/runs`, {
        method: 'POST',
        body: '{}',
      })).json(),
    );
    const rejectRes = decodeUxSuccessResult<{ run: DemoWorkflowRun }>(
      await (await client.request(
        `/api/v1/projects/${DEMO_PROJECT_ID}/workflow/runs/${startReject.run.id}/approvals/resolve`,
        { method: 'POST', body: JSON.stringify({ action: 'reject', comment: 'Hold release' }) },
      )).json(),
    );
    expect(rejectRes.run.status).toBe('cancelled');
    expect(rejectRes.run.result?.publishExecuted).toBe(false);

    const rejectEvents = await readSseEventsUntil(
      `${baseUrl}/api/v1/projects/${DEMO_PROJECT_ID}/rest/workflows/runs/${startReject.run.id}/events`,
      client.cookie,
      (evts) => evts.some((e) => e.data.type === 'workflow.done'),
    );
    expect(rejectEvents.some((e) => e.data.type === 'step.skipped')).toBe(true);
    expect(rejectEvents.some((e) => e.data.type === 'run.cancelled')).toBe(true);
  });

  // case: S-412.5
  it('resets session cleanly, serves valid /demo/bar.js, and rejects oversized bodies with 413', async () => {
    const client = createClient(baseUrl);

    await client.request('/demo/cases/plugin-builder/draft', { method: 'POST', body: '{}' });
    await client.request('/demo/cases/plugin-builder/approve', { method: 'POST', body: '{}' });
    await client.request('/auth/tokens', {
      method: 'POST',
      body: JSON.stringify({ name: 'temp', allowedPermissions: ['@kb-labs/mind'] }),
    });
    await client.request('/api/v1/admin/platform/config', {
      method: 'POST',
      body: JSON.stringify({ slot: 'llm', provider: 'anthropic' }),
    });

    const resetRes = await client.request('/demo/reset', { method: 'POST', body: '{}' });
    expect(resetRes.status).toBe(200);
    const snap = decodeUxSuccessResult<DemoSnapshot>(await resetRes.json());
    expect(snap.registryPluginCount).toBe(0);
    expect(snap.tokens).toHaveLength(0);
    expect(snap.apps).toHaveLength(0);
    expect(snap.workflowRuns).toHaveLength(0);
    expect(snap.auditLog).toHaveLength(0);
    expect(snap.platformConfig.adapters.llm).toBe('@kb-labs/adapters-openai');

    // /demo/bar.js syntax check & anti-slop checks
    const barRes = await client.request('/demo/bar.js');
    expect(barRes.status).toBe(200);
    expect(barRes.res.headers.get('content-type')).toContain('application/javascript');
    const script = await barRes.text();
    expect(() => new Function(script)).not.toThrow();
    expect(script).toBe(renderDemoBarScript());
    expect(script).toContain('attachShadow');
    expect(script).toContain('Simulated · run locally in 2 min with kb-create');
    expect(script).not.toContain('\u2014'); // zero em-dashes

    // Oversized body returns 413
    const huge = JSON.stringify({ padding: 'x'.repeat(MAX_BODY_BYTES + 256) });
    const tooLargeRes = await client.request('/demo/cases/plugin-builder/draft', {
      method: 'POST',
      body: huge,
    });
    expect(tooLargeRes.status).toBe(413);

    // Prototype key lookup returns 400 instead of 500
    const protoRes = await client.request('/platform/v1/constructor/call', {
      method: 'POST',
      body: JSON.stringify({ args: [] }),
    });
    expect(protoRes.status).toBe(400);

    // Per-session caps prevent unbounded growth of pats
    for (let i = 0; i < 60; i += 1) {
      const res = await client.request('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify({ name: `cap-${i}`, allowedPermissions: ['@kb-labs/mind'] }),
      });
      expect(res.status).toBe(201);
    }
    const cappedTokens = await (await client.request('/auth/tokens')).json() as { tokens: unknown[] };
    expect(cappedTokens.tokens.length).toBeLessThanOrEqual(50);
  });

  it('normalizes bare analyticsOrigin to /api/events and disposes SSE streams on eviction', async () => {
    const custom = createDemoGatewayServer({ maxSessions: 1, analyticsOrigin: 'https://kblabs.ru' });
    await new Promise<void>((resolve) => custom.server.listen(0, '127.0.0.1', resolve));
    const addr = custom.server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
    const url = `http://127.0.0.1:${addr.port}`;
    try {
      const barScript = await (await fetch(`${url}/demo/bar.js`)).text();
      expect(barScript).toContain('https://kblabs.ru/api/events');

      const ac = new AbortController();
      const sseRes = await fetch(`${url}/api/v1/events/registry`, { signal: ac.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      await reader.read();

      // New session evicts the first session and closes its active SSE stream
      await fetch(`${url}/demo/state`);
      const nextChunk = await reader.read();
      expect(nextChunk.done).toBe(true);
      ac.abort();
    } finally {
      await custom.close();
    }
  });
});

describe('S-380.7 — public demo-gateway bounds, rate limits, and headers', () => {
  let handle: DemoGatewayServerHandle;
  let baseUrl: string;

  beforeEach(async () => {
    handle = createDemoGatewayServer({ maxSessions: 35, sseHeartbeatMs: 500 });
    await new Promise<void>((resolve) => {
      handle.server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = handle.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await handle.close();
  });

  // case: S-380.7
  it('rejects oversized fields and deep/huge app permissions and keeps /demo/state < 512 KiB', async () => {
    const client = createClient(baseUrl);
    const created = (await (await client.request('/auth/tokens', {
      method: 'POST',
      body: JSON.stringify({
        name: 'bounds-pat',
        allowedPermissions: ['@kb-labs/mind'],
      }),
    })).json()) as { token: string; tokenRecord: { id: string } };

    // Oversized permission (15 KB) rejected with 400
    const hugePerm = await client.request('/demo/cases/scoped-pat/invoke', {
      method: 'POST',
      body: JSON.stringify({ tokenId: created.tokenRecord.id, permission: 'p'.repeat(15_000) }),
    });
    expect(hugePerm.status).toBe(400);

    // Oversized allowedPermissions (too many items / oversized item) rejected with 400
    const tooManyPerms = await client.request('/auth/tokens', {
      method: 'POST',
      body: JSON.stringify({
        name: 'many-perms',
        allowedPermissions: Array.from({ length: 30 }, (_, i) => `perm:${i}`),
      }),
    });
    expect(tooManyPerms.status).toBe(400);

    const hugePermItem = await client.request('/auth/tokens', {
      method: 'POST',
      body: JSON.stringify({
        name: 'huge-perm-item',
        allowedPermissions: ['x'.repeat(200)],
      }),
    });
    expect(hugePermItem.status).toBe(400);

    // Deeply nested / too-many-keys / oversized createApp.permissions rejected with 400
    const deepApp = await client.request('/auth/apps', {
      method: 'POST',
      body: JSON.stringify({
        name: 'deep-app',
        permissions: { a: { b: { c: { d: { e: true } } } } },
      }),
    });
    expect(deepApp.status).toBe(400);

    const manyKeys: Record<string, boolean> = {};
    for (let i = 0; i < 40; i += 1) manyKeys[`k${i}`] = true;
    const manyKeysApp = await client.request('/auth/apps', {
      method: 'POST',
      body: JSON.stringify({ name: 'many-keys-app', permissions: manyKeys }),
    });
    expect(manyKeysApp.status).toBe(400);

    const hugeBytesApp = await client.request('/auth/apps', {
      method: 'POST',
      body: JSON.stringify({
        name: 'huge-bytes-app',
        permissions: { blob: 'z'.repeat(2500) },
      }),
    });
    expect(hugeBytesApp.status).toBe(400);

    // Oversized targetBranch and version (15 KB) rejected with 400
    const hugeBranch = await client.request(`/api/v1/projects/${DEMO_PROJECT_ID}/workflow/runs`, {
      method: 'POST',
      body: JSON.stringify({ targetBranch: 'b'.repeat(15_000), version: '1.0.0' }),
    });
    expect(hugeBranch.status).toBe(400);

    const hugeVersion = await client.request(`/api/v1/projects/${DEMO_PROJECT_ID}/workflow/runs`, {
      method: 'POST',
      body: JSON.stringify({ targetBranch: 'main', version: 'v'.repeat(15_000) }),
    });
    expect(hugeVersion.status).toBe(400);

    // Populate session aggressively with max-valid entries and verify state stays < 512 KiB
    const maxPerms = Array.from({ length: 25 }, (_, i) => `${'a'.repeat(120)}${String(i).padStart(8, '0')}`);
    for (let i = 0; i < 30; i += 1) {
      const r = await client.request('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify({ name: `t${i}`, allowedPermissions: maxPerms }),
      });
      expect(r.status).toBe(201);
    }
    for (let i = 0; i < 30; i += 1) {
      const r = await client.request('/auth/apps', {
        method: 'POST',
        body: JSON.stringify({ name: `a${i}`, permissions: { platform: { blob: 'p'.repeat(1800) } } }),
      });
      expect(r.status).toBe(201);
    }
    for (let i = 0; i < 20; i += 1) {
      const r = await client.request(`/api/v1/projects/${DEMO_PROJECT_ID}/workflow/runs`, {
        method: 'POST',
        body: JSON.stringify({ targetBranch: 'b'.repeat(80), version: '1'.repeat(80) }),
      });
      expect(r.status).toBe(201);
    }

    const stateRes = await client.request('/demo/state');
    expect(stateRes.status).toBe(200);
    const stateText = await stateRes.text();
    expect(Buffer.byteLength(stateText, 'utf8')).toBeLessThan(512 * 1024);
  });

  // case: S-380.7
  it('rate-limits cookie-less session creations per IP with 429 before evicting an existing session', async () => {
    const legit = createClient(baseUrl);
    const init = await legit.request('/demo/state');
    expect(init.status).toBe(200);
    const legitSid = legit.cookie!.split('=')[1]!;
    expect(handle.sessions.has(legitSid)).toBe(true);

    // Flood cookie-less requests from the same loopback IP
    const statuses: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`${baseUrl}/demo/state`);
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
    // Existing legitimate session must remain intact and usable
    expect(handle.sessions.has(legitSid)).toBe(true);
    const followUp = await legit.request('/demo/state');
    expect(followUp.status).toBe(200);
  });

  // case: S-380.7
  it('enforces per-IP concurrent SSE stream limit across distinct sessions with 429', async () => {
    const controllers: AbortController[] = [];
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    try {
      for (let i = 0; i < 8; i += 1) {
        const ac = new AbortController();
        controllers.push(ac);
        const res = await fetch(`${baseUrl}/api/v1/events/registry`, { signal: ac.signal });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        readers.push(reader);
        await reader.read();
      }

      // 9th concurrent stream from a distinct session on the same IP must hit 429
      const ninth = await fetch(`${baseUrl}/api/v1/events/registry`);
      expect(ninth.status).toBe(429);
      expect(ninth.headers.get('x-content-type-options')).toBe('nosniff');
    } finally {
      for (const r of readers) {
        await r.cancel().catch(() => {});
      }
      for (const ac of controllers) {
        ac.abort();
      }
    }
  });

  // case: S-380.7
  it('emits X-Content-Type-Options: nosniff on JSON, JS, and SSE responses', async () => {
    const client = createClient(baseUrl);
    const health = await client.request('/health');
    expect(health.res.headers.get('x-content-type-options')).toBe('nosniff');

    const bar = await client.request('/demo/bar.js');
    expect(bar.res.headers.get('x-content-type-options')).toBe('nosniff');

    const state = await client.request('/demo/state');
    expect(state.res.headers.get('x-content-type-options')).toBe('nosniff');

    const ac = new AbortController();
    const sse = await fetch(`${baseUrl}/api/v1/events/registry`, { signal: ac.signal });
    expect(sse.status).toBe(200);
    expect(sse.headers.get('x-content-type-options')).toBe('nosniff');
    ac.abort();
  });

  // case: S-380.7
  it('respects trustProxy (loopback default vs loopback,uniquelocal vs explicit CIDR) and rejects untrusted public peers', () => {
    const spoofed = { 'x-real-ip': '198.51.100.42', 'x-forwarded-for': '198.51.100.99, 10.0.0.1' };

    // Default 'loopback' trusts loopback only, not Docker bridge or public peers
    expect(resolveClientIp('127.0.0.1', spoofed)).toBe('198.51.100.42');
    expect(resolveClientIp('::ffff:127.0.0.1', spoofed)).toBe('198.51.100.42');
    expect(resolveClientIp('::1', spoofed)).toBe('198.51.100.42');
    expect(resolveClientIp('172.18.0.1', spoofed)).toBe('172.18.0.1');
    expect(resolveClientIp('203.0.113.10', spoofed)).toBe('203.0.113.10');

    // 'loopback,uniquelocal' trusts RFC1918/ULA (Docker bridge NAT) while rejecting public peers
    expect(resolveClientIp('172.18.0.1', spoofed, 'loopback,uniquelocal')).toBe('198.51.100.42');
    expect(resolveClientIp('::ffff:172.18.0.1', spoofed, 'loopback,uniquelocal')).toBe('198.51.100.42');
    expect(resolveClientIp('10.1.2.3', spoofed, 'loopback,uniquelocal')).toBe('198.51.100.42');
    expect(resolveClientIp('192.168.1.10', spoofed, 'loopback,uniquelocal')).toBe('198.51.100.42');
    expect(resolveClientIp('fd00::1', spoofed, 'loopback,uniquelocal')).toBe('198.51.100.42');
    expect(resolveClientIp('203.0.113.10', spoofed, 'loopback,uniquelocal')).toBe('203.0.113.10');

    // Explicit CIDR matching
    expect(resolveClientIp('172.18.0.1', spoofed, '172.18.0.0/16')).toBe('198.51.100.42');
    expect(resolveClientIp('172.19.0.1', spoofed, '172.18.0.0/16')).toBe('172.19.0.1');
  });
});
