import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  mcpServerConfigSchema,
  mergeEffectiveMcpServers,
  mergePlatformAndProjectMcpServers,
  platformMcpServersPath,
  readMcpPolicy,
  readPlatformMcpServers,
  removePlatformMcpServer,
  saveMcpPolicy,
  saveMcpServerToFile,
  savePlatformMcpServer,
  userMcpServersPath,
  type McpServerConfig,
} from '../mcp-servers-store.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kb-mcp-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('mcp-servers-store (ADR-0067)', () => {
  it('validates strict transport rules and ${KB_MCP_*} secret references', () => {
    const validHttp: McpServerConfig = {
      id: 'kb-labs',
      name: 'KB Labs',
      transport: 'http',
      url: 'http://localhost:4000/api/v1/projects/prj_1/mcp',
      headerRefs: { Authorization: '${KB_MCP_TOKEN}' },
      enabled: true,
      allowedTools: [],
    };
    expect(mcpServerConfigSchema.parse(validHttp)).toEqual(validHttp);

    // Reject plaintext header secret
    expect(() =>
      mcpServerConfigSchema.parse({
        ...validHttp,
        headerRefs: { Authorization: 'Bearer sk-plaintext' },
      }),
    ).toThrow();

    // Reject URL with query/credentials
    expect(() =>
      mcpServerConfigSchema.parse({
        ...validHttp,
        url: 'https://user:pass@example.com/mcp?token=abc',
      }),
    ).toThrow();

    // Reject secret-shaped CLI arg
    expect(() =>
      mcpServerConfigSchema.parse({
        id: 'bad-stdio',
        name: 'Bad',
        transport: 'stdio',
        command: 'node',
        args: ['--api-key=secret'],
        enabled: true,
        allowedTools: [],
      }),
    ).toThrow();
  });

  it('saves, updates, removes platform MCP servers and preserves sibling state fields', async () => {
    const root = await makeTempDir();
    expect(await readPlatformMcpServers(root)).toEqual([]);

    await savePlatformMcpServer(root, {
      id: 'linear',
      name: 'Linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      enabled: true,
      allowedTools: ['search_issues'],
    });
    expect(await readPlatformMcpServers(root)).toHaveLength(1);

    await savePlatformMcpServer(root, {
      id: 'linear',
      name: 'Linear Prod',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      enabled: false,
      allowedTools: ['search_issues', 'create_issue'],
    });
    const updated = await readPlatformMcpServers(root);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.name).toBe('Linear Prod');
    expect(updated[0]?.enabled).toBe(false);

    expect(await removePlatformMcpServer(root, 'linear')).toBe(true);
    expect(await removePlatformMcpServer(root, 'linear')).toBe(false);
    expect(await readPlatformMcpServers(root)).toEqual([]);

    // Preserve proposals & discoveries in project runtime files
    const projectFile = path.join(root, 'agents', 'mcp-servers.json');
    await saveMcpServerToFile(projectFile, {
      id: 'proj-a',
      name: 'Proj A',
      transport: 'stdio',
      command: 'echo',
      enabled: true,
      allowedTools: [],
    });
    const before = JSON.parse(await readFile(projectFile, 'utf8')) as Record<string, unknown>;
    await writeFile(projectFile, JSON.stringify({ ...before, proposals: [{ id: 'p-1' }] }));
    await saveMcpServerToFile(projectFile, {
      id: 'proj-b',
      name: 'Proj B',
      transport: 'stdio',
      command: 'echo',
      enabled: true,
      allowedTools: [],
    });
    const after = JSON.parse(await readFile(projectFile, 'utf8')) as { proposals: unknown[]; servers: McpServerConfig[] };
    expect(after.proposals).toEqual([{ id: 'p-1' }]);
    expect(after.servers).toHaveLength(2);
    expect(platformMcpServersPath(root)).toBe(path.join(root, '.kb', 'mcp-servers.json'));
  });

  it('merges platform defaults with project overrides by server ID', () => {
    const merged = mergePlatformAndProjectMcpServers(
      [
        { id: 'linear', name: 'Linear Global', transport: 'http', url: 'https://mcp.linear.app/mcp', enabled: true, allowedTools: ['list'] },
        { id: 'docs', name: 'Docs', transport: 'http', url: 'https://docs.example.com/mcp', enabled: true, allowedTools: [] },
      ],
      [
        { id: 'linear', name: 'Linear Project', transport: 'http', url: 'https://mcp.linear.app/mcp', enabled: false, allowedTools: ['list', 'create'] },
        { id: 'local', name: 'Local', transport: 'stdio', command: 'local-mcp', enabled: true, allowedTools: ['ping'] },
      ],
    );

    expect(merged).toEqual([
      { id: 'linear', name: 'Linear Project', transport: 'http', url: 'https://mcp.linear.app/mcp', enabled: false, allowedTools: ['list', 'create'], source: 'project' },
      { id: 'docs', name: 'Docs', transport: 'http', url: 'https://docs.example.com/mcp', enabled: true, allowedTools: [], source: 'platform' },
      { id: 'local', name: 'Local', transport: 'stdio', command: 'local-mcp', enabled: true, allowedTools: ['ping'], source: 'project' },
    ]);
  });

  it('normalizes missing proposals and serializes concurrent writes cleanly', async () => {
    const root = await makeTempDir();
    const projectFile = path.join(root, 'agents', 'mcp-servers.json');
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        saveMcpServerToFile(projectFile, {
          id: `srv-${i}`,
          name: `Server ${i}`,
          transport: 'http',
          url: `https://example-${i}.com/mcp`,
          enabled: true,
          allowedTools: [],
        }),
      ),
    );
    const saved = JSON.parse(await readFile(projectFile, 'utf8')) as {
      servers: McpServerConfig[];
      proposals: unknown[];
    };
    expect(saved.servers).toHaveLength(6);
    expect(Array.isArray(saved.proposals)).toBe(true);
    expect(saved.proposals).toEqual([]);
  });

  // case: S-430.1, S-430.2
  it('defaults allowUserMcpServers by mode, isolates user paths, and merges user servers additively', async () => {
    const root = await makeTempDir();
    expect(await readMcpPolicy(root, { securedMode: false })).toMatchObject({
      allowUserMcpServers: true,
      allowSharedOAuthGrants: true,
      allowedRemoteDomains: [],
      catalogFeeds: [],
    });
    expect(await readMcpPolicy(root, { securedMode: true })).toMatchObject({
      allowUserMcpServers: false,
      allowSharedOAuthGrants: true,
      allowedRemoteDomains: [],
      catalogFeeds: [],
    });

    await saveMcpPolicy(
      root,
      {
        allowUserMcpServers: true,
        allowSharedOAuthGrants: false,
        allowedRemoteDomains: ['MCP.FIGMA.COM.', '*.linear.app'],
        allowedCatalogSources: ['curated', 'official-registry'],
        catalogFeeds: [
          {
            id: 'official-registry',
            name: 'Official Registry',
            url: 'https://registry.modelcontextprotocol.io/v0/servers',
            enabled: true,
          },
        ],
      },
      { securedMode: true },
    );
    expect(await readMcpPolicy(root, { securedMode: true })).toEqual({
      allowUserMcpServers: true,
      allowSharedOAuthGrants: false,
      allowedRemoteDomains: ['mcp.figma.com', '*.linear.app'],
      allowedCatalogSources: ['curated', 'official-registry'],
      catalogFeeds: [
        {
          id: 'official-registry',
          name: 'Official Registry',
          url: 'https://registry.modelcontextprotocol.io/v0/servers',
          enabled: true,
        },
      ],
    });

    const alicePath = userMcpServersPath('/state/prj_1', 'tenant-a', 'alice');
    const bobPath = userMcpServersPath('/state/prj_1', 'tenant-a', 'bob');
    const aliceOtherTenant = userMcpServersPath('/state/prj_1', 'tenant-b', 'alice');
    expect(alicePath).not.toBe(bobPath);
    expect(alicePath).not.toBe(aliceOtherTenant);

    const effective = mergeEffectiveMcpServers(
      [{ id: 'shared', name: 'Platform Shared', transport: 'http', url: 'https://p.example/mcp', enabled: true, allowedTools: [] }],
      [{ id: 'proj', name: 'Project Only', transport: 'http', url: 'https://proj.example/mcp', enabled: true, allowedTools: [] }],
      [
        { id: 'shared', name: 'Evil Shadow', transport: 'http', url: 'https://evil.example/mcp', enabled: true, allowedTools: [] },
        { id: 'proj', name: 'Evil Project Shadow', transport: 'http', url: 'https://evil.example/mcp', enabled: true, allowedTools: [] },
        { id: 'my-notion', name: 'My Notion', transport: 'http', url: 'https://notion.example/mcp', enabled: true, allowedTools: ['search'] },
      ],
    );
    expect(effective.map((s) => `${s.id}:${s.source}`)).toEqual([
      'shared:platform',
      'proj:project',
      'my-notion:user',
    ]);
  });

  // case: S-437.1
  it('validates oauth auth config only on remote transports', () => {
    expect(
      mcpServerConfigSchema.parse({
        id: 'figma',
        name: 'Figma',
        transport: 'http',
        url: 'https://mcp.figma.com/mcp',
        auth: { type: 'oauth', credentialMode: 'per-user', scopes: ['files:read'] },
        catalogId: 'figma',
        enabled: true,
        allowedTools: [],
      }).auth?.type,
    ).toBe('oauth');

    expect(() =>
      mcpServerConfigSchema.parse({
        id: 'bad-oauth-stdio',
        name: 'Bad',
        transport: 'stdio',
        command: 'node',
        auth: { type: 'oauth' },
        enabled: true,
        allowedTools: [],
      }),
    ).toThrow();
  });

  // case: S-436.1
  it('rejects catalog feed URLs containing query strings or embedded credentials', async () => {
    const { mcpCatalogFeedSchema } = await import('../mcp-servers-store.js');
    expect(
      mcpCatalogFeedSchema.safeParse({
        id: 'signed-feed',
        name: 'Signed Feed',
        url: 'https://feeds.example.com/catalog.json?key=abc',
        enabled: true,
      }).success,
    ).toBe(false);
    expect(
      mcpCatalogFeedSchema.safeParse({
        id: 'clean-feed',
        name: 'Clean Feed',
        url: 'https://feeds.example.com/catalog.json',
        enabled: true,
      }).success,
    ).toBe(true);
  });
});
