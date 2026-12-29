import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePolicy } from '@kb-labs/core-policy';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createInMemoryDocumentDatabase, InMemoryCache } from '@kb-labs/core-platform/inmemory';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import type { IEntityRegistry, ManifestV3 } from '@kb-labs/plugin-contracts';
import { McpDaemonServer } from '../server.js';

interface McpJsonRpcPayload {
  result?: {
    tools?: Array<{ name: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
}

async function readMcpJsonRpc(response: Response): Promise<McpJsonRpcPayload> {
  const body = await response.text();
  const eventData = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .at(-1);
  return JSON.parse(eventData ?? body) as McpJsonRpcPayload;
}

function makePluginManifest(id: string, group: string, cmd: string): ManifestV3 {
  return {
    schema: 'kb.plugin/3',
    id,
    version: '1.0.0',
    display: { name: id },
    cli: {
      commands: [
        {
          path: `${group} ${cmd}`,
          describe: `Run ${group} ${cmd}`,
          handler: './dist/index.js#default',
          mcp: { enabled: true },
        },
      ],
    },
  } as unknown as ManifestV3;
}

const allowedManifest = makePluginManifest('@kb-labs/allowed-plugin', 'allowed', 'ping');
const deniedManifest = makePluginManifest('@kb-labs/denied-plugin', 'denied', 'ping');

function makeCatalog(): IEntityRegistry {
  return {
    snapshot: () => ({
      manifests: [
        { pluginId: allowedManifest.id, manifest: allowedManifest, pluginRoot: '/tmp/allowed', source: { kind: 'workspace', path: '/tmp/allowed' } },
        { pluginId: deniedManifest.id, manifest: deniedManifest, pluginRoot: '/tmp/denied', source: { kind: 'workspace', path: '/tmp/denied' } },
      ],
    }),
  } as unknown as IEntityRegistry;
}

describe('McpDaemonServer plugin RBAC over real HTTP', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  // case: S-403.5
  it('enforces dynamic policy.localSimulatePermissions even when bootstrap passes enforcePluginRbac: false', async () => {
    const { policy } = await resolvePolicy({});
    const daemon = new McpDaemonServer({
      port: 0,
      host: '127.0.0.1',
      logger: new NoOpLogger(),
      cache: new InMemoryCache(),
      catalog: makeCatalog(),
      platform: {
        analytics: { track: async () => undefined },
        documentDatabase: createInMemoryDocumentDatabase(),
        config: {
          getConfig: async (section: string) =>
            section === 'policy'
              ? { localSimulatePermissions: ['plugin:@kb-labs/allowed-plugin:access'] }
              : undefined,
        },
      } as unknown as PlatformContainer,
      projectRoot: '/tmp/mcp-s403-5-test',
      policy,
      authMode: 'local',
      localMcpAuth: 'optional',
      // Mirrors services/mcp/app/src/bootstrap.ts when resolveServiceAuthMode runs in local mode.
      enforcePluginRbac: false,
    });
    const address = await daemon.start();
    cleanups.push(() => daemon.stop());

    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };

    const listRes = await fetch(`${address}/api/v1/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listNames = ((await readMcpJsonRpc(listRes)).result?.tools ?? []).map((t) => t.name);
    expect(listNames).toContain('kb-labs-allowed-plugin__allowed_ping');
    expect(listNames).not.toContain('kb-labs-denied-plugin__denied_ping');

    const callRes = await fetch(`${address}/api/v1/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'kb-labs-denied-plugin__denied_ping', arguments: {} },
      }),
    });
    expect(callRes.status).toBe(200);
    const callPayload = await readMcpJsonRpc(callRes);
    expect(callPayload.result?.isError).toBe(true);
    expect(callPayload.result?.structuredContent).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });
  });

  // case: S-402.5
  // case: S-403.2
  it('filters plugin tools and blocks unauthorized tools/call in secured mode over real HTTP', async () => {
    const internalSecret = ['mcp', 'rbac', 'http', 'internal'].join('-');
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);

    const { policy } = await resolvePolicy({});
    const daemon = new McpDaemonServer({
      port: 0,
      host: '127.0.0.1',
      logger: new NoOpLogger(),
      cache: new InMemoryCache(),
      catalog: makeCatalog(),
      platform: {
        analytics: { track: async () => undefined },
        documentDatabase: createInMemoryDocumentDatabase(),
      } as unknown as PlatformContainer,
      projectRoot: '/tmp/mcp-s402-5-test',
      policy,
      authMode: 'secured',
      gatewayUrl: 'https://gateway.example.test',
    });
    const address = await daemon.start();
    cleanups.push(() => daemon.stop());

    const limitedUser: AuthContext = {
      type: 'user',
      source: 'api-token',
      tokenId: 'pat-limited-1',
      userId: 'usr-limited-1',
      namespaceId: 'ns-acme',
      tier: 'pro',
      permissions: ['plugin:@kb-labs/allowed-plugin:access'],
    };
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...forwardedIdentityHeaders(limitedUser, internalSecret),
    };

    const listRes = await fetch(`${address}/api/v1/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listNames = ((await readMcpJsonRpc(listRes)).result?.tools ?? []).map((t) => t.name);
    expect(listNames).toContain('kb-labs-allowed-plugin__allowed_ping');
    expect(listNames).not.toContain('kb-labs-denied-plugin__denied_ping');

    const callRes = await fetch(`${address}/api/v1/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'kb-labs-denied-plugin__denied_ping', arguments: {} },
      }),
    });
    expect(callRes.status).toBe(200);
    const callPayload = await readMcpJsonRpc(callRes);
    expect(callPayload.result?.isError).toBe(true);
    expect(callPayload.result?.structuredContent).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });
  });
});
