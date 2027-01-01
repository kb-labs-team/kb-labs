// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext, type AuthState } from '@/auth/auth-provider';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import type { DataSources, PlatformMcpServerConfig } from '@kb-labs/studio-data-client';
import { AccountConnectionsPage } from '../account-connections-page';

vi.mock('@/providers/project-context-provider', () => ({
  useProjectContext: () => ({
    projectId: 'prj_demo',
    isSwitchingProject: false,
    setProjectId: vi.fn(),
    finishProjectSwitch: vi.fn(),
  }),
}));

function renderConnections(opts: {
  initialEntry?: string;
  allowUserMcpServers?: boolean;
  policyError403?: boolean;
  userId?: string;
  servers?: PlatformMcpServerConfig[];
  sharedServerIds?: string[];
  saveMcpServer?: ReturnType<typeof vi.fn>;
  removeMcpServer?: ReturnType<typeof vi.fn>;
  testMcpServer?: ReturnType<typeof vi.fn>;
} = {}) {
  const saveMcpServer = opts.saveMcpServer ?? vi.fn(async (input) => ({
    scope: 'user',
    projectId: input.projectId,
    server: input.config,
  }));
  const removeMcpServer = opts.removeMcpServer ?? vi.fn(async (input) => ({
    scope: 'user',
    projectId: input.projectId,
    id: input.id,
    removed: true,
  }));
  const testMcpServer = opts.testMcpServer ?? vi.fn(async () => ({
    discovery: {
      serverId: 'my-notion',
      tools: [{ name: 'search_pages', description: 'Search pages', inputSchema: {}, definitionTokens: 12 }],
      definitionTokens: 12,
    },
  }));
  const getMcpServers = vi.fn(async () => {
    if (opts.policyError403) {
      throw new Error('Personal user-scoped MCP servers are disabled by platform policy.');
    }
    return {
      scope: 'user' as const,
      projectId: 'prj_demo',
      servers: opts.servers ?? [],
      inheritedPlatformServers: [],
      sharedServerIds: opts.sharedServerIds ?? ['shared-docs'],
      mcpPolicy: { allowUserMcpServers: opts.allowUserMcpServers ?? true },
      securedMode: false,
      mcpAuthRequired: true,
      canMintTokens: true,
    };
  });

  const auth = {
    status: 'authenticated',
    user: {
      userId: opts.userId ?? 'u-alice',
      tenantId: 'default',
      email: 'alice@example.com',
      displayName: 'Alice',
      principalKind: 'local',
      accessMode: 'local',
    },
    permissions: new Set(['projects:read']),
    proxyLogoutNotice: false,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
    setAuthState: vi.fn(),
  } as unknown as AuthState;

  const sources = {
    projects: {
      listProjects: vi.fn(async () => [{ id: 'prj_demo', name: 'Demo Project' }]),
    },
    platform: {
      getConfig: vi.fn(),
      getMcpServers,
      saveMcpServer,
      removeMcpServer,
      testMcpServer,
    },
  } as unknown as DataSources;

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={auth}>
        <DataSourcesContext.Provider value={sources}>
          <MemoryRouter initialEntries={[opts.initialEntry ?? '/account/connections']}>
            <AccountConnectionsPage />
          </MemoryRouter>
        </DataSourcesContext.Provider>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );

  return { saveMcpServer, removeMcpServer, testMcpServer };
}

describe('AccountConnectionsPage (ADR-0068 / S-430.4)', () => {
  // P1 #3: policy-disabled 403 alert
  // case: S-430.4
  it('shows policy-disabled explanation when GET returns 403 disabled policy error', async () => {
    renderConnections({ policyError403: true });
    await waitFor(() =>
      expect(screen.getByText('Personal MCP connections are disabled')).toBeTruthy(),
    );
    expect(screen.queryByRole('button', { name: 'Add personal server' })).toBeNull();
  });

  // case: S-430.4
  it('shows policy-disabled explanation when allowUserMcpServers is false', async () => {
    renderConnections({ allowUserMcpServers: false });
    await waitFor(() =>
      expect(screen.getByText('Personal MCP connections are disabled')).toBeTruthy(),
    );
    expect(screen.queryByRole('button', { name: 'Add personal server' })).toBeNull();
  });

  // case: S-430.4
  it('prevents shadowing shared server IDs and supports saving a unique personal server', async () => {
    const { saveMcpServer } = renderConnections({
      allowUserMcpServers: true,
      sharedServerIds: ['shared-docs'],
    });
    const reservedToggle = await screen.findByText(/Reserved shared server IDs \(1\)/i);
    fireEvent.click(reservedToggle);
    await waitFor(() => expect(screen.getByText(/shared-docs/)).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Add personal server' }));
    await waitFor(() => expect(screen.getByLabelText('Server name')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('Server name'), { target: { value: 'My Shadow' } });
    fireEvent.change(screen.getByLabelText('Server ID'), { target: { value: 'shared-docs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    await waitFor(() =>
      expect(screen.getByText(/already uses this ID/i)).toBeTruthy(),
    );
    expect(saveMcpServer).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Server ID'), { target: { value: 'my-notion' } });
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'notion-mcp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save server' }));
    await waitFor(() =>
      expect(saveMcpServer).toHaveBeenCalledWith({
        scope: 'user',
        projectId: 'prj_demo',
        config: {
          id: 'my-notion',
          name: 'My Shadow',
          transport: 'stdio',
          command: 'notion-mcp',
          enabled: true,
          allowedTools: [],
        },
      }),
    );
  });

  // case: S-430.4
  it('confirms removal of an existing personal server', async () => {
    const { removeMcpServer } = renderConnections({
      servers: [
        {
          id: 'my-notion',
          name: 'My Notion',
          transport: 'http',
          url: 'https://notion.example.com/mcp',
          enabled: true,
          allowedTools: ['search'],
        },
      ],
    });
    await waitFor(() => expect(screen.getByText('My Notion')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.getByText('Remove personal server "My Notion"?')).toBeTruthy());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(removeMcpServer).toHaveBeenCalledWith({
        scope: 'user',
        projectId: 'prj_demo',
        id: 'my-notion',
      }),
    );
  });

  // case: S-413.2
  it('lets non-admin users open Connect external agent tab with preselected client', async () => {
    renderConnections({ initialEntry: '/account/connections?tab=connect&client=codex' });
    await waitFor(() => expect(screen.getByText(/codex mcp add/i)).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Create MCP token' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add personal server' })).toBeNull();
  });

  // case: S-413.2, S-430.4
  it('keeps Connect external agent usable even when personal outbound MCP servers are disabled', async () => {
    renderConnections({
      initialEntry: '/account/connections?tab=connect&client=agy',
      policyError403: true,
    });
    await waitFor(() => expect(screen.getByText(/agy mcp add/i)).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Create MCP token' })).toBeTruthy();
  });
});
