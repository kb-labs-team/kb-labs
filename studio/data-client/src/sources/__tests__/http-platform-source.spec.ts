import { describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../client/http-client';
import { MockPlatformSource } from '../../mocks/mock-platform-source';
import { qk } from '../../query-keys';
import { HttpPlatformSource } from '../http-platform-source';
import type { PlatformMcpServerConfig } from '../platform-source';

const sampleServer: PlatformMcpServerConfig = {
  id: 'linear-mcp',
  name: 'Linear',
  transport: 'http',
  url: 'https://mcp.linear.app/mcp',
  headerRefs: { Authorization: '${KB_MCP_LINEAR_TOKEN}' },
  enabled: true,
  allowedTools: ['list_issues'],
};

describe('HttpPlatformSource MCP methods', () => {
  it('lists platform and project MCP servers with expected query params', async () => {
    const client = new HttpClient('/api/v1');
    const fetchSpy = vi.spyOn(client, 'fetch').mockResolvedValue({});
    const source = new HttpPlatformSource(client);

    await source.getMcpServers('platform');
    await source.getMcpServers('platform', null);
    await source.getMcpServers('project', 'proj-1');

    expect(fetchSpy).toHaveBeenNthCalledWith(1, '/platform/mcp/servers', {
      params: { scope: 'platform' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(2, '/platform/mcp/servers', {
      params: { scope: 'platform' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(3, '/platform/mcp/servers', {
      params: { scope: 'project', projectId: 'proj-1' },
    });
  });

  it('saves, removes, and tests MCP servers using the host routes', async () => {
    const client = new HttpClient('/api/v1');
    const fetchSpy = vi.spyOn(client, 'fetch').mockResolvedValue({});
    const source = new HttpPlatformSource(client);

    await source.saveMcpServer({ scope: 'project', projectId: 'proj-1', config: sampleServer });
    await source.saveMcpServer({ scope: 'platform', projectId: null, config: sampleServer });
    await source.removeMcpServer({ scope: 'project', projectId: 'proj-1', id: 'a/b' });
    await source.testMcpServer({ scope: 'project', projectId: 'proj-1', id: 'linear-mcp' });
    await source.testMcpServer({ scope: 'platform', config: sampleServer });

    expect(fetchSpy).toHaveBeenNthCalledWith(1, '/platform/mcp/servers', {
      method: 'PUT',
      data: { scope: 'project', projectId: 'proj-1', config: sampleServer },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(2, '/platform/mcp/servers', {
      method: 'PUT',
      data: { scope: 'platform', config: sampleServer },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(3, '/platform/mcp/servers/a%2Fb', {
      method: 'DELETE',
      params: { scope: 'project', projectId: 'proj-1' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(4, '/platform/mcp/test', {
      method: 'POST',
      data: { scope: 'project', projectId: 'proj-1', id: 'linear-mcp' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(5, '/platform/mcp/test', {
      method: 'POST',
      data: { scope: 'platform', config: sampleServer },
    });
  });

  it('builds stable query keys for platform MCP servers', () => {
    expect(qk.platform.mcpServers('platform')).toEqual(['platform', 'mcp-servers', 'platform', '', '']);
    expect(qk.platform.mcpServers('project', 'proj-1')).toEqual(['platform', 'mcp-servers', 'project', 'proj-1', '']);
    expect(qk.platform.mcpServers('user', 'proj-1', 't1:u1')).toEqual(['platform', 'mcp-servers', 'user', 'proj-1', 't1:u1']);
    expect(qk.platform.mcpClients('proj-1', 'isolated')).toEqual(['platform', 'mcp-clients', 'proj-1', 'isolated']);
  });

  // case: S-413.8
  it('calls host-owned external MCP client inspect, install, and remove routes', async () => {
    const client = new HttpClient('/api/v1');
    const fetchSpy = vi.spyOn(client, 'fetch').mockResolvedValue({});
    const source = new HttpPlatformSource(client);

    await source.getExternalMcpClients('proj-1', 'isolated');
    await source.installExternalMcpClient({ projectId: 'proj-1', client: 'agy', tokenMode: 'shared' });
    await source.removeExternalMcpClient({ projectId: 'proj-1', client: 'codex', tokenMode: 'isolated' });

    expect(fetchSpy).toHaveBeenNthCalledWith(1, '/platform/mcp/clients', {
      params: { projectId: 'proj-1', tokenMode: 'isolated' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(2, '/platform/mcp/clients/install', {
      method: 'POST',
      data: { projectId: 'proj-1', client: 'agy', tokenMode: 'shared' },
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(3, '/platform/mcp/clients/remove', {
      method: 'POST',
      data: { projectId: 'proj-1', client: 'codex', tokenMode: 'isolated' },
    });
  });
});

describe('MockPlatformSource MCP methods', () => {
  it('supports in-memory save, inherit/override list, test, and remove', async () => {
    const mock = new MockPlatformSource();

    await mock.saveMcpServer({ scope: 'platform', config: sampleServer });
    const platformList = await mock.getMcpServers('platform');
    expect(platformList.servers).toHaveLength(1);
    expect(platformList.inheritedPlatformServers).toEqual([]);

    const overrideServer: PlatformMcpServerConfig = {
      ...sampleServer,
      name: 'Linear (Project)',
      enabled: false,
    };
    await mock.saveMcpServer({ scope: 'project', projectId: 'proj-1', config: overrideServer });
    const projectList = await mock.getMcpServers('project', 'proj-1');
    expect(projectList.inheritedPlatformServers).toHaveLength(1);
    expect(projectList.effectiveServers).toEqual([{ ...overrideServer, source: 'project' }]);
    expect(projectList.builtin?.url).toBe('http://localhost:4000/api/v1/projects/proj-1/mcp');

    const discovery = await mock.testMcpServer({ scope: 'project', projectId: 'proj-1', id: 'linear-mcp' });
    expect(discovery.discovery.serverId).toBe('linear-mcp');
    expect(discovery.discovery.tools.length).toBeGreaterThan(0);

    const removed = await mock.removeMcpServer({ scope: 'project', projectId: 'proj-1', id: 'linear-mcp' });
    expect(removed.removed).toBe(true);
    const afterRemove = await mock.getMcpServers('project', 'proj-1');
    expect(afterRemove.effectiveServers).toEqual([{ ...sampleServer, source: 'platform' }]);
  });
});
