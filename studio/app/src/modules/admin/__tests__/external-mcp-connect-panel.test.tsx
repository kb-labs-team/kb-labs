// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthState } from '@/auth/auth-provider';
import { ExternalMcpConnectPanel } from '../external-mcp-connect-panel';

const mockAuthFetch = vi.fn();

vi.mock('@/auth/shared-client', () => ({
  authClient: {
    fetch: (...args: unknown[]) => mockAuthFetch(...args),
  },
}));

function renderPanel(props?: Partial<React.ComponentProps<typeof ExternalMcpConnectPanel>>) {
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
    </AuthContext.Provider>,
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
  it('mints a project-scoped custom MCP token and displays it once', async () => {
    renderPanel();
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledWith('/auth/token-profiles?projectId=prj_1'));

    fireEvent.click(screen.getByText('Custom'));
    const checkbox = await screen.findByRole('checkbox', { name: /Read projects/i });
    fireEvent.click(checkbox);

    fireEvent.click(screen.getByRole('button', { name: 'Create MCP token' }));
    await waitFor(() =>
      expect(screen.getByText(/export KB_MCP_TOKEN=test-token-value/)).toBeTruthy(),
    );

    const postCall = mockAuthFetch.mock.calls.find(([u]) => u === '/auth/tokens');
    expect(postCall).toBeTruthy();
    expect(JSON.parse(String((postCall![1] as RequestInit).body))).toMatchObject({
      allowedProjectIds: ['prj_1'],
      purpose: 'mcp',
      allowedPermissions: ['projects:read'],
    });
  });

  // case: S-413.2
  it('shows info alert when token minting is unavailable', () => {
    renderPanel({ canMintTokens: false });
    expect(screen.getByText(/Sign in with a human account/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create MCP token' })).toBeNull();
  });
});
