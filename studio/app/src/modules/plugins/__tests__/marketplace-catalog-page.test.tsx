/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { DataSources } from '@kb-labs/studio-data-client';
import { AuthContext } from '../../../auth/auth-provider';
import { DataSourcesContext } from '../../../providers/data-sources-provider';
import { ProjectContextProvider } from '../../../providers/project-context-provider';
import { RegistryPackageDetailPage } from '../pages/registry-package-detail-page';

function renderDetail(kind: 'plugin' | 'adapter', trusted = true) {
  const installPlugin = vi.fn().mockResolvedValue({});
  const installAdapter = vi.fn().mockResolvedValue({});
  const sources = {
    projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]) },
    projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
    marketplaceInventory: {
      listPlatformAdapters: vi.fn().mockResolvedValue([]),
      listPlatformPlugins: vi.fn().mockResolvedValue([]),
    },
    marketplaceRegistry: {
      getPackage: vi.fn().mockResolvedValue({
        name: 'display-name', authorHandle: 'kb-labs', primaryKind: kind,
        meta: { name: 'Display Name', identity: `@kb-labs/canonical-${kind}`, version: '1.2.3', permissions: ['network.fetch'] },
        versions: [{ version: '1.2.3', publishedAt: '2026-01-01', integrity: 'sha512-test' }],
      }),
      getStatus: vi.fn().mockResolvedValue({ trustedInstallAvailable: trusted }),
      installPlugin, installAdapter,
    },
  } as unknown as DataSources;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}>
    <AuthContext.Provider value={{ status: 'authenticated', user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local', namespaceId: 'local' },
      permissions: new Set(['plugins:write', 'platform-settings:write']), login: async () => {}, logout: async () => {} }}>
      <DataSourcesContext.Provider value={sources}>
        <ProjectContextProvider>
          <MemoryRouter initialEntries={['/marketplace/registry/kb-labs/display-name']}>
            <Routes><Route path="/marketplace/registry/:handle/:name" element={<RegistryPackageDetailPage />} /></Routes>
          </MemoryRouter>
        </ProjectContextProvider>
      </DataSourcesContext.Provider>
    </AuthContext.Provider>
  </QueryClientProvider>);
  return { installPlugin, installAdapter };
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Registry package detail', () => {
  // cases: S-342.2, S-342.3, S-342.4
  it.each(['plugin', 'adapter'] as const)('reviews and installs a %s using the canonical identity', async (kind) => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    if (kind === 'plugin') {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        ok: true,
        data: {
          permissionsFingerprint: 'fp-test',
          targetDigest: 'sha512-test',
          requiresApproval: false,
          currentPermissions: [],
          nextPermissions: ['network.fetch'],
          addedPermissions: [],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    }
    const { installPlugin, installAdapter } = renderDetail(kind);
    const install = await screen.findByRole('button', { name: `Install ${kind}` });
    await waitFor(() => expect(install.hasAttribute('disabled')).toBe(false));
    fireEvent.click(install);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(`@kb-labs/canonical-${kind}`, { selector: 'code' })).toBeDefined();
    expect(within(dialog).getByText('network.fetch')).toBeDefined();
    const confirm = screen.getByRole('button', { name: 'Confirm install' });
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => kind === 'plugin'
      ? expect(installPlugin).toHaveBeenCalledWith('project-a', '@kb-labs/canonical-plugin@1.2.3')
      : expect(installAdapter).toHaveBeenCalledWith('@kb-labs/canonical-adapter@1.2.3'));
  });

  // case: S-342.5
  it('keeps untrusted packages browseable without allowing installation', async () => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    const { installAdapter } = renderDetail('adapter', false);
    expect(await screen.findByText(/trusted Registry URL and signing key are required/i)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Install adapter' }).hasAttribute('disabled')).toBe(true);
    expect(installAdapter).not.toHaveBeenCalled();
  });
});
