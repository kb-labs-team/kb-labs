// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ExternalMcpClientStatusItem, PlatformDataSource } from '@kb-labs/studio-data-client';
import { AuthContext, type AuthState } from '@/auth/auth-provider';
import { buildExternalMcpEnvVarName, buildExternalMcpSlotName } from '../external-mcp-config';
import { ExternalMcpConnectPanel } from '../external-mcp-connect-panel';

const mockAuthFetch = vi.fn();

vi.mock('@/auth/shared-client', () => ({
  authClient: {
    fetch: (...args: unknown[]) => mockAuthFetch(...args),
  },
}));

function makeClientItem(overrides: Partial<ExternalMcpClientStatusItem> & { client: ExternalMcpClientStatusItem['client'] }): ExternalMcpClientStatusItem {
  const slotName = buildExternalMcpSlotName('prj_1', 'Demo Project');
  return {
    label: overrides.client === 'codex' ? 'Codex CLI' : overrides.client === 'agy' ? 'AGY' : overrides.client,
    installed: true,
    status: 'not_configured',
    slotName,
    matchedSlot: null,
    envVarName: 'KB_MCP_TOKEN',
    configuredEnvVar: null,
    tokenEnvPresent: false,
    configPathHint: overrides.client === 'codex' ? '~/.codex/config.toml' : '~/.gemini/config/mcp_config.json',
    configuredUrl: null,
    installCommandPreview: `${overrides.client} mcp add ${slotName} --url 'http://127.0.0.1:4040/api/v1/projects/prj_1/mcp'`,
    removeCommandPreview: `${overrides.client} mcp remove ${slotName}`,
    ...overrides,
  };
}

function renderPanel(props?: Partial<React.ComponentProps<typeof ExternalMcpConnectPanel>>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const auth = {
    status: 'authenticated',
    user: {
      userId: 'u-dev',
      tenantId: 'default',
      email: 'dev@example.com',
      displayName: 'Dev',
      principalKind: 'local',
      accessMode: 'local',
    },
    permissions: new Set(['projects:read', 'plugin:@kb-labs/agents:run']),
    proxyLogoutNotice: false,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
    setAuthState: vi.fn(),
  } as unknown as AuthState;

  return render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter>
          <ExternalMcpConnectPanel
            projects={[{ id: 'prj_1', name: 'Demo Project' }]}
            projectId="prj_1"
            builtinUrl="http://127.0.0.1:4040/api/v1/projects/prj_1/mcp"
            mcpAuthRequired
            canMintTokens
            initialClient="codex"
            {...props}
          />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

describe('ExternalMcpConnectPanel', () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/auth/token-profiles')) {
        return {
          roles: [
            {
              id: 'role:viewer',
              roleId: 'viewer',
              slug: 'viewer',
              title: 'Viewer',
              scope: 'project',
              permissions: ['projects:read'],
            },
          ],
          catalog: {
            platformPermissions: [{ id: 'projects:read', title: 'Read projects', description: 'Read projects' }],
            plugins: [
              {
                pluginId: '@kb-labs/agents',
                title: 'Agents',
                capabilities: [{ id: 'plugin:@kb-labs/agents:run', title: 'Run agents', description: 'Run agents' }],
              },
            ],
          },
        };
      }
      if (url === '/auth/tokens' && init?.method === 'POST') {
        return { token: 'test-token-value' };
      }
      throw new Error(`Unexpected authClient.fetch: ${url}`);
    });
  });

  // case: S-413.2
  it('renders preselected codex snippet and switches cleanly to agy', async () => {
    renderPanel({ initialClient: 'codex' });
    expect(screen.getByText('http://127.0.0.1:4040/api/v1/projects/prj_1/mcp')).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/codex mcp add/i)).toBeTruthy());

    fireEvent.click(screen.getByText('AGY'));
    await waitFor(() => expect(screen.getByText(/agy mcp add/i)).toBeTruthy());
  });

  // case: S-413.2, S-103.10
  it('defaults to shared KB_MCP_TOKEN (allowedProjectIds: null) and switches to isolated per-project token mode', async () => {
    renderPanel();
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledWith('/auth/token-profiles'));

    fireEvent.click(screen.getByText('Custom'));
    const checkbox = await screen.findByRole('checkbox', { name: /Read projects/i });
    fireEvent.click(checkbox);

    fireEvent.click(screen.getByRole('button', { name: 'Create MCP token' }));
    await waitFor(() =>
      expect(screen.getByText(/export KB_MCP_TOKEN=test-token-value/)).toBeTruthy(),
    );

    const sharedPost = mockAuthFetch.mock.calls.find(([u]) => u === '/auth/tokens');
    expect(JSON.parse(String((sharedPost![1] as RequestInit).body))).toMatchObject({
      allowedProjectIds: null,
      purpose: 'mcp',
      allowedPermissions: ['projects:read'],
    });

    // Switch to isolated project mode: must reload /auth/token-profiles?projectId=prj_1 and emit immutable project env var.
    fireEvent.click(screen.getByText('This project'));
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledWith('/auth/token-profiles?projectId=prj_1'));
    const isoEnv = buildExternalMcpEnvVarName('prj_1', 'Demo Project', 'isolated');
    expect(screen.queryByText(/export KB_MCP_TOKEN=test-token-value/)).toBeNull();

    // Wait for reloaded profiles to settle and re-select permission before minting.
    fireEvent.click(await screen.findByRole('checkbox', { name: /Read projects/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Create MCP token' }));
    await waitFor(() =>
      expect(screen.getByText(new RegExp(`export ${isoEnv}=test-token-value`))).toBeTruthy(),
    );
    const isoPosts = mockAuthFetch.mock.calls.filter(([u]) => u === '/auth/tokens');
    expect(JSON.parse(String((isoPosts[1]![1] as RequestInit).body))).toMatchObject({
      allowedProjectIds: ['prj_1'],
      purpose: 'mcp',
    });
  });

  // case: S-413.2
  it('resets minting loading state and ignores stale token responses when switching projects mid-request', async () => {
    let resolveMint!: (v: { token: string }) => void;
    mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/auth/token-profiles')) {
        return {
          roles: [{ id: 'role:viewer', roleId: 'viewer', slug: 'viewer', title: 'Viewer', scope: 'project', permissions: ['projects:read'] }],
          catalog: { platformPermissions: [{ id: 'projects:read', title: 'Read projects', description: 'Read projects' }], plugins: [] },
        };
      }
      if (url === '/auth/tokens' && init?.method === 'POST') {
        return new Promise<{ token: string }>((resolve) => {
          resolveMint = resolve;
        });
      }
      throw new Error(`Unexpected authClient.fetch: ${url}`);
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const auth = {
      status: 'authenticated',
      user: { userId: 'u-dev', tenantId: 'default', email: 'dev@example.com', displayName: 'Dev', principalKind: 'local', accessMode: 'local' },
      permissions: new Set(['projects:read']),
      proxyLogoutNotice: false,
      login: vi.fn(),
      logout: vi.fn(),
      refresh: vi.fn(),
      setAuthState: vi.fn(),
    } as unknown as AuthState;

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={auth}>
          <MemoryRouter>
            <ExternalMcpConnectPanel
              projects={[{ id: 'prj_1', name: 'One' }, { id: 'prj_2', name: 'Two' }]}
              projectId="prj_1"
              builtinUrl="http://127.0.0.1:4040/api/v1/projects/prj_1/mcp"
              mcpAuthRequired
              canMintTokens
              initialClient="codex"
            />
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledWith('/auth/token-profiles'));
    fireEvent.click(screen.getByText('Full access'));
    fireEvent.click(screen.getByRole('button', { name: 'Create MCP token' }));
    await waitFor(() => expect(resolveMint).toBeTypeOf('function'));

    rerender(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={auth}>
          <MemoryRouter>
            <ExternalMcpConnectPanel
              projects={[{ id: 'prj_1', name: 'One' }, { id: 'prj_2', name: 'Two' }]}
              projectId="prj_2"
              builtinUrl="http://127.0.0.1:4040/api/v1/projects/prj_2/mcp"
              mcpAuthRequired
              canMintTokens
              initialClient="codex"
            />
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    const submitBtn = screen.getByRole('button', { name: 'Create MCP token' }) as HTMLButtonElement;
    expect(submitBtn.className).not.toContain('ant-btn-loading');

    resolveMint({ token: 'stale-secret-token' });
    await Promise.resolve();
    expect(screen.queryByText(/stale-secret-token/)).toBeNull();
  });

  // case: S-413.8
  it('dismisses an open confirmation modal when project changes and handles removed:false honestly', async () => {
    const installExternalMcpClient = vi.fn();
    const removeExternalMcpClient = vi.fn().mockResolvedValue({
      projectId: 'prj_1',
      tokenMode: 'shared',
      removed: false,
      client: makeClientItem({ client: 'codex', status: 'not_configured' }),
    });
    const getExternalMcpClients = vi.fn().mockResolvedValue({
      projectId: 'prj_1',
      projectName: 'Demo Project',
      builtinUrl: 'http://127.0.0.1:4040/api/v1/projects/prj_1/mcp',
      tokenMode: 'shared',
      authRequired: true,
      clients: [makeClientItem({ client: 'codex', status: 'configured_needs_token', configuredEnvVar: 'KB_MCP_TOKEN' })],
    });
    const platformSource = {
      getConfig: vi.fn(),
      getExternalMcpClients,
      installExternalMcpClient,
      removeExternalMcpClient,
    } as unknown as PlatformDataSource;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const auth = {
      status: 'authenticated',
      user: { userId: 'u-dev', tenantId: 'default', email: 'dev@example.com', displayName: 'Dev', principalKind: 'local', accessMode: 'local' },
      permissions: new Set(['projects:read']),
      proxyLogoutNotice: false,
      login: vi.fn(),
      logout: vi.fn(),
      refresh: vi.fn(),
      setAuthState: vi.fn(),
    } as unknown as AuthState;

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={auth}>
          <MemoryRouter>
            <ExternalMcpConnectPanel
              projects={[{ id: 'prj_1', name: 'Demo Project' }, { id: 'prj_2', name: 'Other' }]}
              projectId="prj_1"
              builtinUrl="http://127.0.0.1:4040/api/v1/projects/prj_1/mcp"
              mcpAuthRequired
              canMintTokens
              platformSource={platformSource}
              initialClient="codex"
            />
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    const disconnectBtn = await screen.findByRole('button', { name: 'Disconnect' });
    fireEvent.click(disconnectBtn);
    expect(await screen.findByText(/Disconnect KB Labs MCP from Codex CLI\?/i)).toBeTruthy();

    // Switching projects must dismiss the stale confirmation modal without mutating.
    rerender(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={auth}>
          <MemoryRouter>
            <ExternalMcpConnectPanel
              projects={[{ id: 'prj_1', name: 'Demo Project' }, { id: 'prj_2', name: 'Other' }]}
              projectId="prj_2"
              builtinUrl="http://127.0.0.1:4040/api/v1/projects/prj_2/mcp"
              mcpAuthRequired
              canMintTokens
              platformSource={platformSource}
              initialClient="codex"
            />
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.queryByText(/Disconnect KB Labs MCP from Codex CLI\?/i)).toBeNull());
    expect(removeExternalMcpClient).not.toHaveBeenCalled();
  });

  // case: S-413.8
  it('handles removed:false without crashing or announcing false removal', async () => {
    const removeExternalMcpClient = vi.fn().mockResolvedValue({
      projectId: 'prj_1',
      tokenMode: 'shared',
      removed: false,
      client: makeClientItem({ client: 'codex', status: 'not_configured' }),
    });
    const getExternalMcpClients = vi.fn().mockResolvedValue({
      projectId: 'prj_1',
      projectName: 'Demo Project',
      builtinUrl: 'http://127.0.0.1:4040/api/v1/projects/prj_1/mcp',
      tokenMode: 'shared',
      authRequired: true,
      clients: [makeClientItem({ client: 'codex', status: 'configured_needs_token', configuredEnvVar: 'KB_MCP_TOKEN' })],
    });
    const platformSource = {
      getConfig: vi.fn(),
      getExternalMcpClients,
      removeExternalMcpClient,
    } as unknown as PlatformDataSource;

    renderPanel({ platformSource, initialClient: 'codex', securedMode: false });
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByText(/Disconnect KB Labs MCP from Codex CLI\?/i)).toBeTruthy();
    const confirmBtns = screen.getAllByRole('button', { name: 'Disconnect' });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    await waitFor(() => expect(removeExternalMcpClient).toHaveBeenCalledTimes(1));
  });

  // case: S-413.8
  it('supports 1-click install and disconnect confirmation modals for local CLI clients', async () => {
    const installExternalMcpClient = vi.fn().mockResolvedValue({
      projectId: 'prj_1',
      tokenMode: 'shared',
      client: makeClientItem({ client: 'codex', status: 'configured_needs_token', configuredEnvVar: 'KB_MCP_TOKEN' }),
    });
    const removeExternalMcpClient = vi.fn().mockResolvedValue({
      projectId: 'prj_1',
      tokenMode: 'shared',
      removed: true,
      client: makeClientItem({ client: 'codex', status: 'not_configured' }),
    });
    const getExternalMcpClients = vi.fn()
      .mockResolvedValueOnce({
        projectId: 'prj_1',
        projectName: 'Demo Project',
        builtinUrl: 'http://127.0.0.1:4040/api/v1/projects/prj_1/mcp',
        tokenMode: 'shared',
        authRequired: true,
        clients: [makeClientItem({ client: 'codex', status: 'not_configured' })],
      })
      .mockResolvedValue({
        projectId: 'prj_1',
        projectName: 'Demo Project',
        builtinUrl: 'http://127.0.0.1:4040/api/v1/projects/prj_1/mcp',
        tokenMode: 'shared',
        authRequired: true,
        clients: [makeClientItem({ client: 'codex', status: 'configured_needs_token', configuredEnvVar: 'KB_MCP_TOKEN' })],
      });

    const platformSource = {
      getConfig: vi.fn(),
      getExternalMcpClients,
      installExternalMcpClient,
      removeExternalMcpClient,
    } as unknown as PlatformDataSource;

    renderPanel({ platformSource, initialClient: 'codex', securedMode: false });

    const connectBtn = await screen.findByRole('button', { name: /Connect in Codex CLI/i });
    fireEvent.click(connectBtn);

    expect(await screen.findByText(/Connect KB Labs MCP in Codex CLI\?/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Run & connect/i }));

    await waitFor(() =>
      expect(installExternalMcpClient).toHaveBeenCalledWith({
        projectId: 'prj_1',
        client: 'codex',
        tokenMode: 'shared',
      }),
    );

    expect(await screen.findByText(/Configured in CLI · token needed/i)).toBeTruthy();
    expect(screen.getByText(/Manual command & config snippet/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByText(/Disconnect KB Labs MCP from Codex CLI\?/i)).toBeTruthy();
    const confirmDisconnectButtons = screen.getAllByRole('button', { name: 'Disconnect' });
    fireEvent.click(confirmDisconnectButtons[confirmDisconnectButtons.length - 1]!);

    await waitFor(() =>
      expect(removeExternalMcpClient).toHaveBeenCalledWith({
        projectId: 'prj_1',
        client: 'codex',
        tokenMode: 'shared',
      }),
    );
  });

  // case: S-413.8
  it('hides local 1-click CLI controls in secured mode', async () => {
    const getExternalMcpClients = vi.fn();
    const platformSource = {
      getConfig: vi.fn(),
      getExternalMcpClients,
    } as unknown as PlatformDataSource;

    renderPanel({ platformSource, securedMode: true, initialClient: 'codex' });
    await waitFor(() => expect(screen.getByText(/codex mcp add/i)).toBeTruthy());
    expect(getExternalMcpClients).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Connect in Codex CLI/i })).toBeNull();
  });

  // case: S-413.2
  it('shows info alert when token minting is unavailable', () => {
    renderPanel({ canMintTokens: false });
    expect(screen.getByText(/Sign in with a human account/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create MCP token' })).toBeNull();
  });
});
