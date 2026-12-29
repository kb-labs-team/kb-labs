import { describe, expect, it, vi, afterEach } from 'vitest';
import type { ILogger, IServiceTransport } from '@kb-labs/core-platform';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import type { McpServiceTool } from '../mcp/tool-builder.js';
import { callRegisteredServiceOperation, callServiceTool } from '../mcp/service-tool-router.js';

const tool: McpServiceTool = {
  name: 'workflow__workflow_run',
  description: 'Run a workflow',
  inputSchema: { type: 'object', properties: { input: { type: 'string' } }, required: [], additionalProperties: false },
  serviceId: 'workflow',
  servicePathPrefix: '',
  route: { method: 'POST', path: '/workflows/{workflow-id}/runs', mount: 'project-api', body: true },
};
const logger: ILogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn(), trace: vi.fn(),
  flush: async () => undefined,
  child: () => logger,
};

function transport(call: IServiceTransport['call']): IServiceTransport {
  return {
    connectionInfo: () => undefined,
    resolveProjectService: async () => undefined,
    call,
    stream: async () => { throw new Error('stream is outside this test'); },
  };
}

describe('callServiceTool', () => {
  it('maps GET path and query arguments without a request body', async () => {
    const getTool: McpServiceTool = {
      ...tool,
      inputSchema: { type: 'object', properties: { 'run-id': { type: 'string' }, status: { type: 'string' }, limit: { type: 'number' } }, required: [], additionalProperties: false },
      route: { method: 'GET', path: '/runs/{run-id}', mount: 'project-api' },
    };
    const call = vi.fn<IServiceTransport['call']>().mockResolvedValue({ ok: true, statusCode: 200, payload: [] });
    await callServiceTool(getTool, { 'run-id': 'release/one', status: 'failed', limit: 5 }, transport(call), logger);
    expect(call).toHaveBeenCalledWith('workflow', {
      path: '/api/v1/runs/release%2Fone?status=failed&limit=5',
      metadata: { 'http-method': 'GET' },
    });
  });

  it('dispatches the declaration route through IServiceTransport', async () => {
    const call = vi.fn<IServiceTransport['call']>().mockResolvedValue({ ok: true, statusCode: 200, payload: { runId: 'r1' } });
    const result = await callServiceTool(tool, { 'workflow-id': 'release/one', input: '{}' }, transport(call), logger);
    expect(call).toHaveBeenCalledWith('workflow', {
      path: '/api/v1/workflows/release%2Fone/runs',
      metadata: { 'content-type': 'application/json', 'http-method': 'POST' },
      payload: { input: '{}' },
    });
    expect(result.isError).toBe(false);
  });

  it('returns a catalogued error when the service transport call fails', async () => {
    const call = vi.fn<IServiceTransport['call']>().mockRejectedValue(new Error('connection refused'));
    const result = await callServiceTool(tool, { 'workflow-id': 'missing' }, transport(call), logger);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_UNEXPECTED' } });
  });

  afterEach(() => {
    delete process.env.GATEWAY_INTERNAL_SECRET;
  });

  it('forwards signed identity headers to downstream services for callServiceTool (S-381.3)', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-internal-secret-s381';
    const authCtx: AuthContext = {
      type: 'user',
      userId: 'usr-alice',
      namespaceId: 'acme',
      tier: 'pro',
      permissions: ['workflow:read'],
      source: 'session',
    };
    const call = vi.fn<IServiceTransport['call']>().mockResolvedValue({ ok: true, statusCode: 200, payload: { ok: true } });
    await callServiceTool(tool, { 'workflow-id': 'wf-1', input: '{}' }, transport(call), logger, authCtx);
    const metadata = call.mock.calls[0]?.[1].metadata ?? {};
    expect(metadata['x-kb-auth-user-id']).toBe('usr-alice');
    expect(metadata['x-kb-auth-namespace-id']).toBe('acme');
    expect(metadata['x-internal-secret']).toBe('test-internal-secret-s381');
  });

  it('forwards signed identity headers for callRegisteredServiceOperation (S-381.3)', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'test-internal-secret-s381';
    const authCtx: AuthContext = {
      type: 'user',
      userId: 'usr-bob',
      namespaceId: 'beta',
      tier: 'pro',
      permissions: ['workflow:execute'],
      source: 'session',
    };
    const call = vi.fn<IServiceTransport['call']>().mockResolvedValue({ ok: true, statusCode: 200, payload: { started: true } });
    const result = await callRegisteredServiceOperation(
      { runId: 'r-9' },
      {
        serviceId: 'workflow',
        commandId: 'workflow.start',
        description: 'Start workflow',
        execute: async (input, send) => send({ method: 'POST', path: '/runs', payload: input }),
      },
      '/api/v1',
      'http://127.0.0.1:4000',
      transport(call),
      logger,
      authCtx,
    );
    expect(result.isError).toBe(false);
    const metadata = call.mock.calls[0]?.[1].metadata ?? {};
    expect(metadata['x-kb-auth-user-id']).toBe('usr-bob');
    expect(metadata['x-kb-auth-namespace-id']).toBe('beta');
    expect(metadata['x-internal-secret']).toBe('test-internal-secret-s381');
    expect(call.mock.calls[0]?.[1].path).toBe('/api/v1/runs');
  });
});
