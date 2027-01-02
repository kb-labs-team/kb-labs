// @vitest-environment jsdom
import * as React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useStudioSystem, type StudioSystemOpenResult, type StudioSystemTarget } from '@kb-labs/studio-hooks';

const mockUseAuth = vi.fn();

vi.mock('../../auth/auth-provider', () => ({
  useAuth: () => mockUseAuth(),
}));

vi.mock('../project-context-provider', () => ({
  useProjectContext: () => ({ projectId: 'prj_demo' }),
}));

vi.mock('../data-sources-provider', () => ({
  useDataSources: () => ({
    projects: { listProjects: async () => [{ id: 'prj_demo', name: 'Demo' }] },
    platform: {
      listMcpServers: async () => ({
        servers: [],
        builtin: { url: 'http://localhost:3000/api/v1/projects/prj_demo/mcp', enabled: true },
        mcpAuthRequired: true,
        canMintTokens: true,
      }),
    },
  }),
}));

vi.mock('../../modules/admin/external-mcp-connect-panel', () => ({
  ExternalMcpConnectPanel: ({ initialClient, projectId }: { initialClient?: string; projectId?: string | null }) => (
    <div data-testid="mock-connect-panel" data-client={initialClient} data-project={projectId ?? ''} />
  ),
}));

import { StudioSystemHostProvider, resolveStudioSystemPath } from '../system-host-provider';

afterEach(() => {
  cleanup();
  mockUseAuth.mockReset();
});

function Probe({ target, presentation }: { target: StudioSystemTarget; presentation?: 'drawer' | 'navigate' }) {
  const sys = useStudioSystem();
  const location = useLocation();
  const [result, setResult] = React.useState<StudioSystemOpenResult | null>(null);
  return (
    <div>
      <span data-testid="path">{location.pathname + location.search}</span>
      <span data-testid="allowed">{String(sys.canOpen(target))}</span>
      <span data-testid="result">{result ? `${result.opened}:${result.mode}` : ''}</span>
      <button type="button" onClick={() => setResult(sys.open(target, presentation ? { presentation } : undefined))}>
        trigger
      </button>
    </div>
  );
}

function wrap(node: React.ReactNode, initialEntry = '/p/agent') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <StudioSystemHostProvider>{node}</StudioSystemHostProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('StudioSystemHostProvider (S-508.1, S-508.2, S-508.3)', () => {
  // case: S-508.1
  it('opens host-owned in-place drawer for account.connections connect and navigates on Open full page', () => {
    mockUseAuth.mockReturnValue({
      status: 'authenticated',
      permissions: new Set(['plugins:read']),
      user: { userId: 'u1', tenantId: 't1', principalKind: 'human', accessMode: 'secured' },
    });

    wrap(<Probe target={{ kind: 'account.connections', tab: 'connect', client: 'agy' }} presentation="drawer" />);
    expect(screen.getByTestId('allowed').textContent).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'trigger' }));
    expect(screen.getByTestId('result').textContent).toBe('true:drawer');
    expect(screen.getByTestId('path').textContent).toBe('/p/agent');
    const panel = screen.getByTestId('mock-connect-panel');
    expect(panel.getAttribute('data-client')).toBe('agy');
    expect(panel.getAttribute('data-project')).toBe('prj_demo');

    fireEvent.click(screen.getByRole('button', { name: /Open full page/i }));
    expect(screen.getByTestId('path').textContent).toBe('/account/connections?tab=connect&client=agy');
  });

  // case: S-508.2
  it('denies admin.mcp for non-admin users and refuses unknown/plugin targets without navigating', () => {
    mockUseAuth.mockReturnValue({
      status: 'authenticated',
      permissions: new Set(['plugins:read']),
      user: { userId: 'u1', tenantId: 't1', principalKind: 'human', accessMode: 'secured' },
    });

    wrap(<Probe target={{ kind: 'admin.mcp' }} />);
    expect(screen.getByTestId('allowed').textContent).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'trigger' }));
    expect(screen.getByTestId('result').textContent).toBe('false:denied');
    expect(screen.getByTestId('path').textContent).toBe('/p/agent');

    cleanup();
    wrap(<Probe target={{ kind: 'plugin.other' } as unknown as StudioSystemTarget} />);
    expect(screen.getByTestId('allowed').textContent).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'trigger' }));
    expect(screen.getByTestId('result').textContent).toBe('false:unavailable');
    expect(screen.getByTestId('path').textContent).toBe('/p/agent');
  });

  // case: S-508.3
  it('resolves canonical routes for every typed StudioSystemTarget kind', () => {
    expect(resolveStudioSystemPath({ kind: 'account.connections', tab: 'servers' })).toBe('/account/connections?tab=servers');
    expect(resolveStudioSystemPath({ kind: 'account.tokens' })).toBe('/account/tokens');
    expect(resolveStudioSystemPath({ kind: 'account.quotas' })).toBe('/account/quotas');
    expect(resolveStudioSystemPath({ kind: 'admin.mcp' })).toBe('/admin/platform/mcp');
    expect(resolveStudioSystemPath({ kind: 'admin.quotas' })).toBe('/admin/platform/quotas');
    expect(resolveStudioSystemPath({ kind: 'marketplace.package', packageId: '@kb-labs/agents' })).toBe('/marketplace/package/@kb-labs/agents');
    expect(resolveStudioSystemPath({ kind: 'settings.general' })).toBe('/settings');
  });
});
