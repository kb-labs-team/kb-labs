import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import { createInMemoryDocumentDatabase, InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { Policy } from '@kb-labs/core-policy';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import {
  AUTH_TOKEN_TOOLS,
  executeAuthTokenToolCall,
  extractCallerAuthHeaders,
  isHumanUserSession,
  listAuthTokenTools,
} from '../mcp/auth-tokens.js';
import { McpDaemonServer } from '../server.js';

const INTERNAL_SECRET = 'test-mcp-token-mgmt-secret';
const TOOL_NAMES = [
  'kb-labs__auth_tokens_list',
  'kb-labs__auth_tokens_create',
  'kb-labs__auth_tokens_revoke',
] as const;

const requestLogger: ILogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  flush: async () => {},
  child: () => requestLogger,
};

const humanBrowserCtx: AuthContext = {
  type: 'user',
  source: 'browser-session',
  userId: 'user-1',
  tokenId: 'session-jti-1',
  namespaceId: 'tenant-1',
  tier: 'free',
  permissions: ['projects:read'],
};

const humanCliCtx: AuthContext = {
  type: 'user',
  source: 'cli-session',
  userId: 'user-1',
  tokenId: 'cli-jti-1',
  namespaceId: 'tenant-1',
  tier: 'free',
  permissions: ['projects:read'],
};

const apiTokenCtx: AuthContext = {
  type: 'user',
  source: 'api-token',
  userId: 'user-1',
  tokenId: 'pat-1',
  namespaceId: 'tenant-1',
  tier: 'free',
  permissions: ['projects:read'],
};

const machineCtx: AuthContext = {
  type: 'machine',
  userId: 'host-1',
  tokenId: 'machine-jti-1',
  namespaceId: 'tenant-1',
  tier: 'free',
  permissions: ['host:connect'],
};

interface JsonRpcPayload {
  result?: {
    tools?: Array<{ name: string }>;
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
}

async function readMcpJsonRpc(response: Response): Promise<JsonRpcPayload> {
  expect(response.status).toBe(200);
  const body = await response.text();
  const eventData = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .at(-1);
  return JSON.parse(eventData ?? body) as JsonRpcPayload;
}

describe('MCP human-only token management helpers', () => {
  // case: S-103.7
  it('exposes token management tools only to human user sessions', () => {
    expect(AUTH_TOKEN_TOOLS.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    expect(listAuthTokenTools(humanBrowserCtx).map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    expect(listAuthTokenTools(humanCliCtx).map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    expect(listAuthTokenTools(apiTokenCtx)).toEqual([]);
    expect(listAuthTokenTools(machineCtx)).toEqual([]);
    expect(listAuthTokenTools(null)).toEqual([]);
  });

  // case: S-103.7
  it('allows only canonical browser-session and cli-session human auth sources', () => {
    expect(isHumanUserSession(humanBrowserCtx)).toBe(true);
    expect(isHumanUserSession(humanCliCtx)).toBe(true);
    expect(isHumanUserSession({ ...humanCliCtx, source: undefined })).toBe(false);
    expect(isHumanUserSession({ ...humanCliCtx, source: 'local-studio' })).toBe(false);
    expect(isHumanUserSession(apiTokenCtx)).toBe(false);
    expect(isHumanUserSession(machineCtx)).toBe(false);
  });

  // case: S-103.7
  it('extracts only caller auth headers and never copies internal identity headers', () => {
    expect(extractCallerAuthHeaders({
      authorization: 'Bearer cli-jwt',
      cookie: 'kb_access=abc; kb_csrf=xyz',
      'x-csrf-token': 'xyz',
      'x-internal-secret': 'secret',
      'x-kb-auth-source': 'browser-session',
      'x-kb-auth-user-id': 'spoofed',
      'x-extra': 'ignored',
    })).toEqual({
      authorization: 'Bearer cli-jwt',
      cookie: 'kb_access=abc; kb_csrf=xyz',
      'x-csrf-token': 'xyz',
    });
  });

  // case: S-103.7
  it('rejects direct tool calls from API tokens and machine tokens with KB_AUTH_FORBIDDEN', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    for (const ctx of [apiTokenCtx, machineCtx]) {
      for (const name of TOOL_NAMES) {
        const result = await executeAuthTokenToolCall({
          name,
          args: name === 'kb-labs__auth_tokens_create'
            ? { name: 'nested' }
            : name === 'kb-labs__auth_tokens_revoke'
              ? { tokenId: 'pat-1' }
              : {},
          authCtx: ctx,
          gatewayUrl: 'http://gateway.test',
          callerHeaders: { authorization: 'Bearer kbl_pat_secret' },
          logger: requestLogger,
          fetchImpl: fetchMock,
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          ok: false,
          error: {
            code: 'KB_AUTH_FORBIDDEN',
            hint: expect.stringMatching(/human user session/i),
          },
        });
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // case: S-103.7
  it('lists, creates, and revokes tokens for a human session while forwarding only caller headers', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { tokens: [{ tokenId: 'pat-1', name: 'nightly CI', issuedAt: 1000 }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        token: 'kbl_pat_once',
        tokenRecord: { tokenId: 'pat-2', name: 'agent', issuedAt: 2000 },
      }), { status: 201, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const callerHeaders = {
      authorization: 'Bearer human-cli-jwt',
      cookie: 'kb_access=abc; kb_csrf=csrf-1',
      'x-csrf-token': 'csrf-1',
      'x-internal-secret': 'must-not-forward',
      'x-kb-auth-source': 'browser-session',
    };

    const listed = await executeAuthTokenToolCall({
      name: 'kb-labs__auth_tokens_list',
      args: {},
      authCtx: humanCliCtx,
      gatewayUrl: 'http://gateway.test/some/path',
      callerHeaders,
      logger: requestLogger,
      fetchImpl: fetchMock,
    });
    expect(listed.isError).toBe(false);
    expect(listed.structuredContent).toMatchObject({
      ok: true,
      data: { tokens: [{ tokenId: 'pat-1', name: 'nightly CI', issuedAt: 1000 }] },
    });

    const created = await executeAuthTokenToolCall({
      name: 'kb-labs__auth_tokens_create',
      args: { name: '  agent  ', expiresInDays: 30 },
      authCtx: humanBrowserCtx,
      gatewayUrl: 'http://gateway.test',
      callerHeaders,
      logger: requestLogger,
      fetchImpl: fetchMock,
    });
    expect(created.isError).toBe(false);
    expect(created.structuredContent).toMatchObject({
      ok: true,
      data: { token: 'kbl_pat_once', tokenRecord: { tokenId: 'pat-2', name: 'agent', issuedAt: 2000 } },
    });

    const revoked = await executeAuthTokenToolCall({
      name: 'kb-labs__auth_tokens_revoke',
      args: { tokenId: 'pat-2' },
      authCtx: humanBrowserCtx,
      gatewayUrl: 'http://gateway.test',
      callerHeaders,
      logger: requestLogger,
      fetchImpl: fetchMock,
    });
    expect(revoked.isError).toBe(false);
    expect(revoked.structuredContent).toMatchObject({ ok: true, data: { ok: true } });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://gateway.test/auth/tokens',
      expect.objectContaining({
        method: 'GET',
        headers: {
          authorization: 'Bearer human-cli-jwt',
          cookie: 'kb_access=abc; kb_csrf=csrf-1',
          'x-csrf-token': 'csrf-1',
        },
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://gateway.test/auth/tokens',
      expect.objectContaining({
        method: 'POST',
        headers: {
          authorization: 'Bearer human-cli-jwt',
          cookie: 'kb_access=abc; kb_csrf=csrf-1',
          'x-csrf-token': 'csrf-1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'agent', expiresInDays: 30 }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'http://gateway.test/auth/tokens/pat-2/revoke',
      expect.objectContaining({
        method: 'POST',
        headers: {
          authorization: 'Bearer human-cli-jwt',
          cookie: 'kb_access=abc; kb_csrf=csrf-1',
          'x-csrf-token': 'csrf-1',
        },
      }),
    );
  });

  // case: S-103.7
  it('validates create and revoke inputs and propagates Gateway KB_AUTH_FORBIDDEN envelopes', async () => {
    const fetchMock = vi.fn<typeof fetch>();

    const blankName = await executeAuthTokenToolCall({
      name: 'kb-labs__auth_tokens_create',
      args: { name: '   ' },
      authCtx: humanCliCtx,
      gatewayUrl: 'http://gateway.test',
      callerHeaders: { authorization: 'Bearer human-cli-jwt' },
      logger: requestLogger,
      fetchImpl: fetchMock,
    });
    expect(blankName.isError).toBe(true);
    expect(blankName.structuredContent).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

    const badExpiry = await executeAuthTokenToolCall({
      name: 'kb-labs__auth_tokens_create',
      args: { name: 'agent', expiresInDays: 366 },
      authCtx: humanCliCtx,
      gatewayUrl: 'http://gateway.test',
      callerHeaders: { authorization: 'Bearer human-cli-jwt' },
      logger: requestLogger,
      fetchImpl: fetchMock,
    });
    expect(badExpiry.isError).toBe(true);
    expect(badExpiry.structuredContent).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
    expect(fetchMock).not.toHaveBeenCalled();

    const forbidden = createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission: 'human user session' },
      hint: 'Sign in with a human user session.',
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: forbidden }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }));
    const gatewayDenied = await executeAuthTokenToolCall({
      name: 'kb-labs__auth_tokens_list',
      args: {},
      authCtx: humanCliCtx,
      gatewayUrl: 'http://gateway.test',
      callerHeaders: { authorization: 'Bearer human-cli-jwt' },
      logger: requestLogger,
      fetchImpl: fetchMock,
    });
    expect(gatewayDenied.isError).toBe(true);
    expect(gatewayDenied.structuredContent).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN', hint: 'Sign in with a human user session.' },
    });
  });
});

describe('McpDaemonServer token management boundary', () => {
  const cleanups: Array<() => Promise<void>> = [];
  const originalSecret = process.env.GATEWAY_INTERNAL_SECRET;

  afterEach(async () => {
    if (originalSecret === undefined) {
      delete process.env.GATEWAY_INTERNAL_SECRET;
    } else {
      process.env.GATEWAY_INTERNAL_SECRET = originalSecret;
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  // case: S-103.7
  it('hides token tools from API tokens in tools/list, rejects direct tools/call, and forwards human headers', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    const seen: Array<{ method?: string; url?: string; headers: IncomingMessage['headers']; body: string }> = [];
    const gateway = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = '';
      req.on('data', (chunk) => { body += String(chunk); });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/auth/tokens' && req.method === 'GET') {
          res.end(JSON.stringify({ ok: true, data: { tokens: [{ tokenId: 'pat-1', name: 'ci', issuedAt: 1000 }] } }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => { gateway.listen(0, '127.0.0.1', resolve); });
    const gatewayAddress = gateway.address();
    if (!gatewayAddress || typeof gatewayAddress === 'string') {
      throw new Error('Expected TCP gateway mock address');
    }
    const gatewayUrl = `http://127.0.0.1:${gatewayAddress.port}`;
    cleanups.push(() => new Promise<void>((resolve) => { gateway.close(() => { resolve(); }); }));

    const catalog = {
      snapshot: () => ({ manifests: [] }),
    } as unknown as IEntityRegistry;
    const daemon = new McpDaemonServer({
      port: 0,
      host: '127.0.0.1',
      logger: new NoOpLogger(),
      cache: new InMemoryCache(),
      catalog,
      platform: {
        analytics: { track: async () => undefined },
        documentDatabase: createInMemoryDocumentDatabase(),
      } as unknown as PlatformContainer,
      projectRoot: '/tmp/mcp-token-mgmt-test',
      policy: { schemaVersion: '1.0', default: 'allow', rules: [] } satisfies Policy,
      authMode: 'secured',
      gatewayUrl,
    });
    const mcpAddress = await daemon.start();
    cleanups.push(() => daemon.stop());
    const mcpUrl = `${mcpAddress}/api/v1/mcp`;

    const postMcp = (
      auth: AuthContext,
      extraHeaders: Record<string, string>,
      method: string,
      params: Record<string, unknown>,
    ) => fetch(mcpUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...forwardedIdentityHeaders(auth, INTERNAL_SECRET),
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });

    const apiList = await readMcpJsonRpc(await postMcp(apiTokenCtx, { authorization: 'Bearer kbl_pat_secret' }, 'tools/list', {}));
    const apiToolNames = (apiList.result?.tools ?? []).map((tool) => tool.name);
    for (const name of TOOL_NAMES) {
      expect(apiToolNames).not.toContain(name);
    }

    const apiCall = await readMcpJsonRpc(await postMcp(
      apiTokenCtx,
      { authorization: 'Bearer kbl_pat_secret' },
      'tools/call',
      { name: 'kb-labs__auth_tokens_list', arguments: {} },
    ));
    expect(apiCall.result?.isError).toBe(true);
    expect(apiCall.result?.structuredContent).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(seen).toHaveLength(0);

    const humanList = await readMcpJsonRpc(await postMcp(humanCliCtx, { authorization: 'Bearer human-jwt' }, 'tools/list', {}));
    const humanToolNames = (humanList.result?.tools ?? []).map((tool) => tool.name);
    for (const name of TOOL_NAMES) {
      expect(humanToolNames).toContain(name);
    }

    const humanCall = await readMcpJsonRpc(await postMcp(
      humanCliCtx,
      { authorization: 'Bearer human-jwt', cookie: 'kb_access=abc', 'x-csrf-token': 'csrf-1' },
      'tools/call',
      { name: 'kb-labs__auth_tokens_list', arguments: {} },
    ));
    expect(humanCall.result?.isError).toBe(false);
    expect(humanCall.result?.structuredContent).toMatchObject({
      ok: true,
      data: { tokens: [{ tokenId: 'pat-1', name: 'ci', issuedAt: 1000 }] },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.authorization).toBe('Bearer human-jwt');
    expect(seen[0]?.headers.cookie).toBe('kb_access=abc');
    expect(seen[0]?.headers['x-csrf-token']).toBe('csrf-1');
    expect(seen[0]?.headers['x-internal-secret']).toBeUndefined();
    expect(seen[0]?.headers['x-kb-auth-source']).toBeUndefined();
  });
});
