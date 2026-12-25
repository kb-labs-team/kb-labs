import { describe, expect, it, vi } from 'vitest';
import { createMcpAgentTools } from '../src/mcp/agent-tools.js';
import type { ProjectMcpService } from '../src/mcp/project-service.js';

describe('createMcpAgentTools proposals routing (ADR-0068 / P1 #7)', () => {
  it('posts mcp_add to Host /api/v1/platform/mcp/proposals instead of local private store', async () => {
    const legacyPropose = vi.fn();
    const service = {
      list: vi.fn(async () => []),
      propose: legacyPropose,
    } as unknown as ProjectMcpService;
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      data: {
        proposal: {
          proposalId: 'prop-host-1',
          operation: 'add',
          serverId: 'linear',
          status: 'pending',
          createdAt: '2026-12-25T10:00:00.000Z',
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const tools = createMcpAgentTools(service, 'sess-1', {
      gatewayUrl: 'http://127.0.0.1:4020',
      projectId: 'prj_demo',
      fetchImpl: fetchImpl as typeof fetch,
    });
    const addTool = tools.find((t) => t.definition.function.name === 'mcp_add')!;
    const result = await addTool.executor({
      config: {
        id: 'linear',
        name: 'Linear',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        enabled: true,
        allowedTools: ['search'],
      },
    });

    expect(result.success).toBe(true);
    expect(legacyPropose).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:4020/api/v1/platform/mcp/proposals',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('forwards caller authorization headers and pinned projectId to Host proposals endpoint', async () => {
    const service = {
      list: vi.fn(async () => []),
      propose: vi.fn(),
    } as unknown as ProjectMcpService;
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      data: {
        proposal: {
          proposalId: 'prop-host-2',
          operation: 'add',
          serverId: 'figma',
          status: 'pending',
          createdAt: '2026-12-25T10:00:00.000Z',
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const tools = createMcpAgentTools(service, 'sess-2', {
      gatewayUrl: 'http://127.0.0.1:4020',
      projectId: 'prj_pinned',
      headers: {
        authorization: 'Bearer user-jwt',
        'x-internal-secret': 'should-never-forward',
      },
      fetchImpl: fetchImpl as typeof fetch,
    });
    const addTool = tools.find((t) => t.definition.function.name === 'mcp_add')!;
    const result = await addTool.executor({
      config: {
        id: 'figma',
        name: 'Figma',
        transport: 'http',
        url: 'https://mcp.figma.com/mcp',
        enabled: true,
        allowedTools: [],
      },
    });

    expect(result.success).toBe(true);
    const callArgs = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const reqHeaders = callArgs[1].headers as Record<string, string>;
    expect(reqHeaders.authorization).toBe('Bearer user-jwt');
    expect(reqHeaders['x-internal-secret']).toBeUndefined();
    expect(JSON.parse(String(callArgs[1].body))).toMatchObject({
      scope: 'project',
      projectId: 'prj_pinned',
      serverId: 'figma',
    });
  });

  it('fails explicitly when useMcp() is absent and no Gateway URL is configured', async () => {
    const prev = process.env.KB_GATEWAY_URL;
    delete process.env.KB_GATEWAY_URL;
    try {
      const legacyPropose = vi.fn();
      const service = {
        list: vi.fn(async () => []),
        propose: legacyPropose,
      } as unknown as ProjectMcpService;
      const tools = createMcpAgentTools(service, 'sess-1');
      const addTool = tools.find((t) => t.definition.function.name === 'mcp_add')!;
      const result = await addTool.executor({
        config: {
          id: 'linear',
          name: 'Linear',
          transport: 'http',
          url: 'https://mcp.linear.app/mcp',
          enabled: true,
          allowedTools: [],
        },
      });
      expect(result.success).toBe(false);
      expect(legacyPropose).not.toHaveBeenCalled();
    } finally {
      if (prev !== undefined) {
        process.env.KB_GATEWAY_URL = prev;
      }
    }
  });
});
