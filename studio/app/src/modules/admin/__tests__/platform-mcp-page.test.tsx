// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext, type AuthState } from '@/auth/auth-provider';
import { authClient } from '@/auth/shared-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import type { DataSources, PlatformMcpProposal, PlatformMcpServerConfig } from '@kb-labs/studio-data-client';
import { PlatformMcpPage } from '../platform-mcp-page';

vi.mock('@/providers/project-context-provider', () => ({
  useProjectContext: () => ({
    projectId: 'prj_demo',
    isSwitchingProject: false,
    setProjectId: vi.fn(),
    finishProjectSwitch: vi.fn(),
  }),
  useOptionalProjectContext: () => ({
    projectId: 'prj_demo',
    isSwitchingProject: false,
    setProjectId: vi.fn(),
    finishProjectSwitch: vi.fn(),
  }),
}));

function makeAuth(permissions: string[] = ['*']): AuthState {
  return {
    status: 'authenticated',
    user: {
      userId: 'u-1',
      email: 'owner@example.com',
      tenantId: 'default',
      displayName: 'Owner',
      principalKind: 'local',
      accessMode: 'local',
    },
    permissions: new Set(permissions),
    proxyLogoutNotice: false,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
    setAuthState: vi.fn(),
  } as unknown as AuthState;
}

function renderPage(opts: {
  initialEntry?: string;
  securedMode?: boolean;
  permissions?: string[];
  platformServers?: PlatformMcpServerConfig[];
  projectServers?: PlatformMcpServerConfig[];
  proposals?: PlatformMcpProposal[];
  allowUserMcpServers?: boolean;
  allowSharedOAuthGrants?: boolean;
  saveMcpServer?: ReturnType<typeof vi.fn>;
  testMcpServer?: ReturnType<typeof vi.fn>;
  updateMcpPolicy?: ReturnType<typeof vi.fn>;
  approveMcpProposal?: ReturnType<typeof vi.fn>;
  declineMcpProposal?: ReturnType<typeof vi.fn>;
} = {}) {
  const saveMcpServer = opts.saveMcpServer ?? vi.fn(async (input) => ({
    scope: input.scope,
    projectId: input.projectId ?? undefined,
    server: input.config,
  }));
  const removeMcpServer = vi.fn(async (input) => ({
    scope: input.scope,
    projectId: input.projectId ?? undefined,
    id: input.id,
    removed: true,
  }));
  const testMcpServer = opts.testMcpServer ?? vi.fn(async () => ({
    discovery: {
      serverId: 'linear',
      tools: Array.from({ length: 24 }, (_, idx) => ({
        name: `tool_${idx}`,
        description: `Tool ${idx}`,
        inputSchema: {},
        definitionTokens: 10,
      })),
      definitionTokens: 240,
    },
  }));
  const updateMcpPolicy = opts.updateMcpPolicy ?? vi.fn(async (policy) => ({ mcpPolicy: policy }));
  const approveMcpProposal = opts.approveMcpProposal ?? vi.fn(async (input) => ({
    proposal: { proposalId: input.id, status: 'approved', applied: true },
  }));
  const declineMcpProposal = opts.declineMcpProposal ?? vi.fn(async (input) => ({
    proposal: { proposalId: input.id, status: 'declined', applied: false },
  }));
  const listMcpProposals = vi.fn(async () => ({ proposals: opts.proposals ?? [] }));

  const platformServers = opts.platformServers ?? [
    {
      id: 'shared-docs',
      name: 'Shared Docs',
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      enabled: true,
      allowedTools: ['search'],
    },
  ];
  const projectServers = opts.projectServers ?? [];

  const getMcpServers = vi.fn(async (scope: 'platform' | 'project', projectId?: string | null) => ({
    scope,
    ...(projectId ? { projectId } : {}),
    servers: scope === 'platform' ? platformServers : projectServers,
    inheritedPlatformServers: scope === 'project' ? platformServers : [],
    effectiveServers:
      scope === 'project'
        ? [
            ...platformServers.map((s) => ({ ...s, source: 'platform' as const })),
            ...projectServers.map((s) => ({ ...s, source: 'project' as const })),
          ]
        : undefined,
    builtin:
      scope === 'project'
        ? {
            id: 'kb-labs' as const,
            name: 'KB Labs' as const,
            transport: 'http' as const,
            url: `http://127.0.0.1:4020/api/v1/projects/${projectId ?? 'prj_demo'}/mcp`,
          }
        : undefined,
    securedMode: opts.securedMode ?? false,
    mcpAuthRequired: true,
    canMintTokens: true,
    mcpPolicy: {
      allowUserMcpServers: opts.allowUserMcpServers ?? true,
      allowSharedOAuthGrants: opts.allowSharedOAuthGrants ?? true,
    },
  }));

  const sources = {
    projects: {
      list: vi.fn(async () => [
        { id: 'prj_demo', name: 'Demo Project', path: '/tmp/demo', status: 'active' },
      ]),
    },
    platform: {
      getConfig: vi.fn(),
      getMcpServers,
      saveMcpServer,
      removeMcpServer,
      testMcpServer,
      updateMcpPolicy,
      listMcpProposals,
      approveMcpProposal,
      declineMcpProposal,
    },
  } as unknown as DataSources;

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={makeAuth(opts.permissions)}>
        <DataSourcesContext.Provider value={sources}>
          <MemoryRouter initialEntries={[opts.initialEntry ?? '/admin/platform/mcp']}>
            <PlatformMcpPage />
          </MemoryRouter>
        </DataSourcesContext.Provider>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );

  return { saveMcpServer, removeMcpServer, testMcpServer, getMcpServers, updateMcpPolicy, approveMcpProposal, declineMcpProposal };
}

describe('PlatformMcpPage (ADR-0067 / S-374.3 / S-374.9 / S-413.2)', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
  });

  // case: S-374.9
  it('routes built-in KB Labs MCP activation through explicit confirmation and supports clipboard fallback', async () => {
    const { saveMcpServer } = renderPage({ initialEntry: '/admin/platform/mcp?scope=project' });

    await waitFor(() => expect(screen.getByText('Connect built-in KB Labs MCP')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Copy MCP config' }));
    await waitFor(() => expect(screen.getByText(/Clipboard access is unavailable/i)).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Connect built-in KB Labs MCP' }));
    await waitFor(() => expect(screen.getByText('Enable this server for agent use?')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(saveMcpServer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Connect built-in KB Labs MCP' }));
    await waitFor(() => expect(screen.getByText('Enable this server for agent use?')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Enable server' }));
    await waitFor(() =>
      expect(saveMcpServer).toHaveBeenCalledWith({
        scope: 'project',
        projectId: 'prj_demo',
        config: {
          id: 'kb-labs',
          name: 'KB Labs',
          transport: 'http',
          url: 'http://127.0.0.1:4020/api/v1/projects/prj_demo/mcp',
          enabled: true,
          allowedTools: [],
        },
      }),
    );
  });

  // case: S-374.19
  it('requires explicit project permissions before binding the local built-in server', async () => {
    const fetch = vi.spyOn(authClient, 'fetch').mockImplementation(async <T,>(path: string): Promise<T> => {
      if (path === '/auth/token-profiles') { return { roles: [] } as T; }
      if (path === '/v1/admin/rbac/catalog') { return { platformPermissions: ['workflow:read', '*'] } as T; }
      if (path === '/auth/tokens') { return { bound: true, tokenRecord: {} } as T; }
      throw new Error('Unexpected request');
    });
    try {
      renderPage({
        initialEntry: '/admin/platform/mcp?scope=project',
        projectServers: [{
          id: 'kb-labs', name: 'KB Labs', transport: 'http',
          url: 'http://127.0.0.1:4020/api/v1/projects/prj_demo/mcp',
          enabled: true, allowedTools: [],
        }],
      });
      const open = await screen.findByRole('button', { name: 'Authorize built-in MCP' });
      fireEvent.click(open);
      expect((screen.getByRole('button', { name: 'Authorize' }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(fetch.mock.calls.some(([path]) => path === '/auth/tokens')).toBe(false);
      fireEvent.click(open);
      const permission = await screen.findByRole('checkbox', { name: /Workflow.*Read/i });
      fireEvent.click(permission);
      fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
      await waitFor(() => expect(fetch).toHaveBeenCalledWith('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify({
          name: 'KB Labs built-in MCP', purpose: 'mcp', allowedProjectIds: ['prj_demo'],
          allowedPermissions: ['workflow:read'], expiresInDays: 30, delivery: 'builtin-mcp',
        }),
      }));
    } finally {
      fetch.mockRestore();
    }
  });

  // case: S-374.19
  it('does not offer local authorization on a secured host', async () => {
    renderPage({
      initialEntry: '/admin/platform/mcp?scope=project', securedMode: true,
      projectServers: [{ id: 'kb-labs', name: 'KB Labs', transport: 'http', url: 'https://example.com/mcp', enabled: true, allowedTools: [] }],
    });
    await screen.findByText('KB Labs');
    expect(screen.queryByRole('button', { name: 'Authorize built-in MCP' })).toBeNull();
  });

  // case: S-374.3
  it('tests a draft server only after confirmation and paginates discovered tools', async () => {
    const { testMcpServer } = renderPage();

    await waitFor(() => expect(screen.getByText('Shared Docs')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    fireEvent.change(screen.getByPlaceholderText('Linear'), { target: { value: 'Linear' } });
    fireEvent.change(screen.getByPlaceholderText('linear'), { target: { value: 'linear' } });
    fireEvent.change(screen.getByPlaceholderText('npx'), { target: { value: 'linear-mcp' } });

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(screen.getByText('Test this MCP connection?')).toBeTruthy());
    expect(testMcpServer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm connection' }));
    await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy());
    expect(screen.getByText(/0 \/ 24 selected/)).toBeTruthy();
    expect(screen.getByText('1 / 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('2 / 2')).toBeTruthy());
  });

  // case: S-413.2
  it('renders external agent onboarding snippets on connect tab with UI Kit controls', async () => {
    renderPage({ initialEntry: '/admin/platform/mcp?tab=connect&scope=project' });

    await waitFor(() => expect(screen.getByText('External coding agent setup')).toBeTruthy());
    expect(screen.getByText('Endpoint')).toBeTruthy();
    fireEvent.click(screen.getByText('Codex CLI'));
    expect(screen.getByText(/bearer_token_env_var = "KB_MCP_TOKEN"/)).toBeTruthy();
    expect(screen.getByText('~/.codex/config.toml')).toBeTruthy();
    expect(screen.getByText('Create MCP token')).toBeTruthy();
  });

  // case: S-429.4, S-430.1
  it('renders pending MCP proposals with approve/decline and platform policy switch', async () => {
    const { updateMcpPolicy, approveMcpProposal, declineMcpProposal } = renderPage({
      allowUserMcpServers: true,
      proposals: [
        {
          proposalId: 'prop-1',
          scope: 'platform',
          tenantId: 'default',
          requestedByActorId: 'agent:coder',
          operation: 'add',
          serverId: 'proposed-docs',
          reason: 'Need docs search',
          status: 'pending',
          applied: false,
          createdAt: '2026-12-25T10:00:00Z',
          config: {
            id: 'proposed-docs',
            name: 'Proposed Docs',
            transport: 'http',
            url: 'https://docs.example.com/mcp',
            enabled: true,
            allowedTools: ['search_docs'],
          },
        },
      ],
    });

    await waitFor(() => expect(screen.getByText('Pending MCP proposals')).toBeTruthy());
    expect(screen.getByText('Proposed Docs')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(approveMcpProposal).toHaveBeenCalledWith({
        id: 'prop-1',
        scope: 'platform',
        projectId: null,
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() =>
      expect(declineMcpProposal).toHaveBeenCalledWith({
        id: 'prop-1',
        scope: 'platform',
        projectId: null,
      }),
    );

    fireEvent.click(screen.getByRole('switch', { name: 'Allow personal user MCP servers' }));
    await waitFor(() =>
      expect(updateMcpPolicy).toHaveBeenCalledWith({ allowUserMcpServers: false }),
    );
  });

  // case: S-437.1, S-438.1
  it('renders Import mcp.json button and OAuth authorization controls for OAuth servers', async () => {
    renderPage({
      platformServers: [
        {
          id: 'figma',
          name: 'Figma',
          transport: 'http',
          url: 'https://mcp.figma.com/mcp',
          auth: { type: 'oauth', credentialMode: 'shared-optional' },
          enabled: true,
          allowedTools: ['get_file'],
        },
      ],
    });
    await waitFor(() => expect(screen.getByText('Figma')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Import mcp.json' })).toBeTruthy();
    expect(screen.getByText('Authorization required')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Authorize' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Authorize shared' })).toBeTruthy();
  });

  // case: S-437.1
  it('clamps OAuth credentialMode to per-user in JSON editor mode when shared grants are disabled', async () => {
    const saveMcpServer = vi.fn(async (input) => ({
      scope: input.scope,
      projectId: input.projectId ?? undefined,
      server: input.config,
    }));
    renderPage({
      allowSharedOAuthGrants: false,
      saveMcpServer,
      platformServers: [],
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add server' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('JSON'));
    const textarea = await within(dialog).findByRole('textbox');
    fireEvent.change(textarea, {
      target: {
        value: JSON.stringify({
          id: 'figma-json',
          name: 'Figma JSON',
          transport: 'http',
          url: 'https://mcp.figma.com/mcp',
          auth: { type: 'oauth', credentialMode: 'shared-optional' },
          enabled: true,
          allowedTools: [],
        }),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    await waitFor(() =>
      expect(saveMcpServer).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'platform',
          config: expect.objectContaining({
            id: 'figma-json',
            auth: { type: 'oauth', credentialMode: 'per-user' },
          }),
        }),
      ),
    );
  });
});
