import { describe, expect, it, vi } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  MCP_PROPOSE_SERVER_TOOL_NAME,
  executeMcpProposeServerToolCall,
  listMcpProposeServerTools,
} from '../mcp/mcp-propose-server.js';

describe('kb_mcp_propose_server (ADR-0068 / S-429.2)', () => {
  // case: S-429.2
  it('exposes the tool only when authenticated and enforces project pinning + strict header forwarding', async () => {
    expect(listMcpProposeServerTools(false)).toEqual([]);
    expect(listMcpProposeServerTools(true).map((t) => t.name)).toEqual([MCP_PROPOSE_SERVER_TOOL_NAME]);

    const unauth = await executeMcpProposeServerToolCall({
      args: { operation: 'add', serverId: 'linear' },
      authCtx: null,
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {},
      logger: new NoOpLogger(),
    });
    expect(unauth.isError).toBe(true);

    const mismatch = await executeMcpProposeServerToolCall({
      args: { operation: 'add', serverId: 'linear', projectId: 'prj_other' },
      authCtx: { type: 'user', source: 'browser-session', namespaceId: 't1', tier: 'pro', userId: 'u1', permissions: [] },
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {},
      logger: new NoOpLogger(),
    });
    expect(mismatch.isError).toBe(true);

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, data: { proposal: { proposalId: 'prop-1', status: 'pending' } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const ok = await executeMcpProposeServerToolCall({
      args: {
        operation: 'add',
        serverId: 'linear',
        config: { id: 'linear', name: 'Linear', transport: 'http', url: 'https://mcp.linear.app/mcp', enabled: true, allowedTools: [] },
        reason: 'Need issue search',
      },
      authCtx: { type: 'user', source: 'browser-session', namespaceId: 't1', tier: 'pro', userId: 'u1', permissions: [] },
      projectId: 'prj_1',
      gatewayUrl: 'http://127.0.0.1:4020',
      callerHeaders: {
        authorization: 'Bearer kbl_pat_demo',
        'x-internal-secret': 'should-never-forward',
      },
      logger: new NoOpLogger(),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(ok.isError).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4020/api/v1/platform/mcp/proposals');
    expect((init.headers as Record<string, string>)['x-internal-secret']).toBeUndefined();
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer kbl_pat_demo');
  });
});
