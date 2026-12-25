import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createInMemoryDocumentDatabase, InMemoryCache } from '@kb-labs/core-platform/inmemory';
import type { Policy } from '@kb-labs/core-policy';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import {
  PLUGIN_PROPOSE_ENABLE_TOOL_NAME,
  executePluginProposeEnableToolCall,
  isPluginProposeEnableToolName,
  listPluginProposeEnableTools,
} from '../mcp/plugin-propose-enable.js';
import { McpDaemonServer } from '../server.js';

const INTERNAL_SECRET = 'test-mcp-plugin-propose-secret';

const apiTokenCtx: AuthContext = {
  type: 'user',
  source: 'api-token',
  userId: 'user-1',
  tokenId: 'pat-1',
  namespaceId: 'tenant-1',
  tier: 'free',
  permissions: ['projects:read', 'plugins:read'],
};

interface JsonRpcPayload {
  result?: {
    tools?: Array<{ name: string }>;
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: { ok?: boolean; data?: unknown };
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

describe('MCP kb_plugin_propose_enable tool (S-416.4)', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    delete process.env.GATEWAY_INTERNAL_SECRET;
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  // case: S-416.4
  it('exposes kb_plugin_propose_enable to authenticated callers and rejects spoofed fields', async () => {
    expect(isPluginProposeEnableToolName('kb_plugin_propose_enable')).toBe(true);
    expect(listPluginProposeEnableTools(true).map((t) => t.name)).toEqual([PLUGIN_PROPOSE_ENABLE_TOOL_NAME]);
    expect(listPluginProposeEnableTools(false)).toEqual([]);

    const unauth = await executePluginProposeEnableToolCall({
      args: { packageId: '@kb-labs/commit' },
      authCtx: null,
      projectId: 'proj-1',
      gatewayUrl: 'http://127.0.0.1:4000',
      callerHeaders: {},
      logger: new NoOpLogger(),
    });
    expect(unauth.isError).toBe(true);

    const spoofed = await executePluginProposeEnableToolCall({
      args: { packageId: '@kb-labs/commit', permissions: ['fake'] },
      authCtx: apiTokenCtx,
      projectId: 'proj-1',
      gatewayUrl: 'http://127.0.0.1:4000',
      callerHeaders: { authorization: 'Bearer kbl_pat_test' },
      logger: new NoOpLogger(),
    });
    expect(spoofed.isError).toBe(true);
    const firstBlock = spoofed.content?.[0];
    expect(firstBlock?.type === 'text' ? firstBlock.text : '').toContain('KB_RUNTIME_MCP_INVALID_ARGUMENTS');
  });

  // case: S-416.4
  it('forwards only caller auth headers to Host POST /api/v1/plugins/propose-enable through McpDaemonServer', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    const seen: Array<{ method?: string; url?: string; headers: IncomingMessage['headers']; body: string }> = [];

    const mockGateway = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            proposalId: 'prop-1',
            activityId: 'act-1',
            interactionId: 'req-1',
            packageId: '@kb-labs/commit',
            status: 'pending',
          },
        }));
      });
    });

    await new Promise<void>((resolve) => {
      mockGateway.listen(0, '127.0.0.1', resolve);
    });
    const gwAddress = mockGateway.address();
    const gatewayUrl = `http://127.0.0.1:${typeof gwAddress === 'object' && gwAddress ? gwAddress.port : 0}`;
    servers.push({
      close: () => new Promise<void>((resolve, reject) => {
        mockGateway.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      }),
    });

    const logger = new NoOpLogger();
    const registry: IEntityRegistry = {
      snapshot: () => ({ manifests: [], services: [], version: 1 } as unknown as ReturnType<IEntityRegistry['snapshot']>),
    } as unknown as IEntityRegistry;
    const platform = {
      logger,
      cache: new InMemoryCache(),
      documentDatabase: createInMemoryDocumentDatabase(),
      config: { getConfig: async () => ({}) },
      getAdapter: () => undefined,
      analytics: { track: async () => undefined },
    } as unknown as PlatformContainer;
    const policy = {
      schemaVersion: '1.0',
      default: 'allow',
      rules: [],
    } satisfies Policy;

    const mcpServer = new McpDaemonServer({
      port: 0,
      host: '127.0.0.1',
      logger,
      cache: new InMemoryCache(),
      catalog: registry,
      platform,
      projectRoot: process.cwd(),
      projectId: 'proj-1',
      policy,
      authMode: 'secured',
      gatewayUrl,
    });
    const addr = await mcpServer.start();
    const mcpUrl = `${addr}/api/v1/mcp`;
    servers.push({ close: () => mcpServer.stop() });

    const identityHeaders = forwardedIdentityHeaders(apiTokenCtx, INTERNAL_SECRET);
    const listRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        ...identityHeaders,
        authorization: 'Bearer kbl_pat_secret_example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const listPayload = await readMcpJsonRpc(listRes);
    expect(listPayload.result?.tools?.map((t) => t.name)).toContain(PLUGIN_PROPOSE_ENABLE_TOOL_NAME);

    const callRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        ...identityHeaders,
        authorization: 'Bearer kbl_pat_secret_example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: PLUGIN_PROPOSE_ENABLE_TOOL_NAME,
          arguments: { packageId: '@kb-labs/commit', reason: 'Generate commit messages' },
        },
      }),
    });
    const callPayload = await readMcpJsonRpc(callRes);
    expect(callPayload.result?.isError).toBe(false);
    expect(callPayload.result?.structuredContent?.data).toMatchObject({
      proposalId: 'prop-1',
      interactionId: 'req-1',
      status: 'pending',
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.url).toBe('/api/v1/plugins/propose-enable');
    expect(seen[0]?.headers.authorization).toBe('Bearer kbl_pat_secret_example');
    expect(seen[0]?.headers['x-kb-internal-secret']).toBeUndefined();
    expect(seen[0]?.headers['x-kb-auth-user-id']).toBeUndefined();
    expect(JSON.parse(seen[0]!.body)).toEqual({
      projectId: 'proj-1',
      packageId: '@kb-labs/commit',
      reason: 'Generate commit messages',
    });
  });
});
