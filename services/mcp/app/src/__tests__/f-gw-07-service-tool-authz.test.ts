import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePolicy, type Policy } from '@kb-labs/core-policy';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createInMemoryDocumentDatabase, InMemoryCache } from '@kb-labs/core-platform/inmemory';
import type { IServiceTransport } from '@kb-labs/core-platform';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import type { IEntityRegistry, ServiceManifest } from '@kb-labs/plugin-contracts';
import { canExecuteServiceTool, createPermits, isWildcardAllowAllPolicy } from '../mcp/authz.js';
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

const workflowManifest: ServiceManifest = {
  schema: 'kb.service/1',
  id: 'workflow',
  name: 'Workflow',
  version: '1.0.0',
  runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
  commands: [
    {
      kind: 'service',
      name: 'workflow run',
      description: 'Run a workflow',
      scope: 'project',
      category: 'workflow',
      jsonTest: {},
      flags: {},
      route: { method: 'POST', path: '/runs', mount: 'project-api', body: true },
    },
  ],
};

const zeroPermUser: AuthContext = {
  type: 'user',
  source: 'api-token',
  tokenId: 'pat-zero-perm',
  userId: 'user-zero-1',
  namespaceId: 'ns-acme',
  tier: 'free',
  permissions: [],
};

const wildcardOwner: AuthContext = {
  type: 'user',
  source: 'api-token',
  tokenId: 'pat-owner',
  userId: 'user-owner-1',
  namespaceId: 'ns-acme',
  tier: 'pro',
  permissions: ['*'],
};

const workflowWriter: AuthContext = {
  type: 'user',
  source: 'api-token',
  tokenId: 'pat-writer',
  userId: 'user-writer-1',
  namespaceId: 'ns-acme',
  tier: 'pro',
  permissions: ['workflows:write'],
};

const readerOnly: AuthContext = {
  type: 'user',
  source: 'api-token',
  tokenId: 'pat-reader',
  userId: 'user-reader-1',
  namespaceId: 'ns-acme',
  tier: 'free',
  permissions: ['plugins:read'],
};

describe('F-GW-07 serviceTools fail closed against DEFAULT_POLICY wildcard allow', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('detects wildcard allow-all and empty-rules policies', async () => {
    const { policy: defaultPolicy } = await resolvePolicy({});
    expect(isWildcardAllowAllPolicy(defaultPolicy)).toBe(true);
    expect(isWildcardAllowAllPolicy({ schemaVersion: '1.0', default: 'allow', rules: [] })).toBe(true);
    expect(isWildcardAllowAllPolicy({
      schemaVersion: '1.0',
      rules: [{ action: 'mcp.write', allow: ['*'] }],
    })).toBe(true);
    expect(isWildcardAllowAllPolicy({
      schemaVersion: '1.0',
      default: 'deny',
      rules: [{ action: 'mcp.write', resource: 'workflow', allow: ['workflows:write'] }],
    })).toBe(false);
    expect(isWildcardAllowAllPolicy({
      schemaVersion: '1.0',
      rules: [{ action: '*', deny: ['*'] }],
    })).toBe(false);
  });

  it('denies zero-permission and unrelated callers under DEFAULT_POLICY and empty rules in secured mode', async () => {
    const { policy: defaultPolicy } = await resolvePolicy({});
    const emptyRulesPolicy: Policy = { schemaVersion: '1.0', default: 'allow', rules: [] };
    const actionWildcardPolicy: Policy = {
      schemaVersion: '1.0',
      rules: [{ action: 'mcp.write', allow: ['*'] }],
    };

    for (const policy of [defaultPolicy, emptyRulesPolicy, actionWildcardPolicy]) {
      expect(canExecuteServiceTool({
        policy,
        authCtx: zeroPermUser,
        authMode: 'secured',
        callerPermissions: [],
        serviceId: 'workflow',
        permits: createPermits(policy, zeroPermUser),
      })).toBe(false);

      expect(canExecuteServiceTool({
        policy,
        authCtx: readerOnly,
        authMode: 'secured',
        callerPermissions: readerOnly.permissions,
        serviceId: 'workflow',
        permits: createPermits(policy, readerOnly),
      })).toBe(false);

      expect(canExecuteServiceTool({
        policy,
        authCtx: wildcardOwner,
        authMode: 'secured',
        callerPermissions: wildcardOwner.permissions,
        serviceId: 'workflow',
        permits: createPermits(policy, wildcardOwner),
      })).toBe(true);
    }
  });

  it('honors explicit deny rules even for wildcard callers and explicit allow rules for matching permissions', async () => {
    const { policy: defaultPolicy } = await resolvePolicy({});
    const wildcardWithDeny: Policy = {
      schemaVersion: '1.0',
      rules: [
        ...defaultPolicy.rules,
        { action: 'mcp.write', resource: 'workflow', deny: ['*'] },
      ],
    };
    expect(canExecuteServiceTool({
      policy: wildcardWithDeny,
      authCtx: wildcardOwner,
      authMode: 'secured',
      callerPermissions: wildcardOwner.permissions,
      serviceId: 'workflow',
      permits: createPermits(wildcardWithDeny, wildcardOwner),
    })).toBe(false);

    const explicitPolicy: Policy = {
      schemaVersion: '1.0',
      default: 'deny',
      rules: [{ action: 'mcp.write', resource: 'workflow', allow: ['workflows:write'] }],
    };
    expect(canExecuteServiceTool({
      policy: explicitPolicy,
      authCtx: zeroPermUser,
      authMode: 'secured',
      callerPermissions: [],
      serviceId: 'workflow',
      permits: createPermits(explicitPolicy, zeroPermUser),
    })).toBe(false);
    expect(canExecuteServiceTool({
      policy: explicitPolicy,
      authCtx: readerOnly,
      authMode: 'secured',
      callerPermissions: readerOnly.permissions,
      serviceId: 'workflow',
      permits: createPermits(explicitPolicy, readerOnly),
    })).toBe(false);
    expect(canExecuteServiceTool({
      policy: explicitPolicy,
      authCtx: workflowWriter,
      authMode: 'secured',
      callerPermissions: workflowWriter.permissions,
      serviceId: 'workflow',
      permits: createPermits(explicitPolicy, workflowWriter),
    })).toBe(true);
  });

  it('denies simulated zero-permission callers in local mode while preserving unrestricted local mode', async () => {
    const { policy: defaultPolicy } = await resolvePolicy({});
    expect(canExecuteServiceTool({
      policy: defaultPolicy,
      authCtx: null,
      authMode: 'local',
      callerPermissions: [],
      serviceId: 'workflow',
      permits: () => true,
      hasSimulatedPermissions: true,
    })).toBe(false);

    expect(canExecuteServiceTool({
      policy: defaultPolicy,
      authCtx: zeroPermUser,
      authMode: 'local',
      callerPermissions: [],
      serviceId: 'workflow',
      permits: createPermits(defaultPolicy, zeroPermUser),
    })).toBe(false);

    expect(canExecuteServiceTool({
      policy: defaultPolicy,
      authCtx: null,
      authMode: 'local',
      callerPermissions: ['*'],
      serviceId: 'workflow',
      permits: () => true,
      hasSimulatedPermissions: false,
    })).toBe(true);
  });

  it('hides and blocks serviceTools for a zero-permission caller in secured McpDaemonServer using DEFAULT_POLICY', async () => {
    const internalSecret = ['f-gw-07', 'internal', 'secret'].join('-');
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);

    const { policy: defaultPolicy } = await resolvePolicy({});
    const serviceCall = vi.fn<IServiceTransport['call']>(async () => ({
      ok: true,
      statusCode: 200,
      payload: { runId: 'run-should-not-happen' },
    }));
    const serviceTransport: IServiceTransport = {
      connectionInfo: () => undefined,
      resolveProjectService: async () => undefined,
      call: serviceCall,
      stream: async () => {
        throw new Error('stream is unused in this test');
      },
    };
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
      projectRoot: '/tmp/mcp-f-gw-07-test',
      policy: defaultPolicy,
      authMode: 'secured',
      gatewayUrl: 'https://gateway.example.test',
      serviceManifests: [workflowManifest],
      serviceTransport,
    });
    const address = await daemon.start();
    cleanups.push(() => daemon.stop());

    const syntheticBearer = ['kbl', 'pat', 'fixture', 'zero'].join('_');
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${syntheticBearer}`,
      ...forwardedIdentityHeaders(zeroPermUser, internalSecret),
    };

    const listRes = await fetch(`${address}/api/v1/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listPayload = await readMcpJsonRpc(listRes);
    expect((listPayload.result?.tools ?? []).map((t) => t.name)).not.toContain('workflow__workflow_run');

    const callRes = await fetch(`${address}/api/v1/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'workflow__workflow_run', arguments: {} },
      }),
    });
    expect(callRes.status).toBe(200);
    const callPayload = await readMcpJsonRpc(callRes);
    expect(callPayload.result?.isError).toBe(true);
    expect(callPayload.result?.structuredContent).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });
    expect(serviceCall).not.toHaveBeenCalled();
  });
});
