/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { MarketplaceInstallDialog, MarketplaceInstallReview } from '../components/marketplace-install-dialog';

function renderDialog(request: Parameters<typeof MarketplaceInstallDialog>[0]['request'], onClose = vi.fn()) {
  localStorage.setItem('kb-studio-active-project', 'project-a');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sources = {
    projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]) },
    projectPlugins: { installPlugin: vi.fn() },
    marketplaceRegistry: { installPlugin: vi.fn(), installAdapter: vi.fn() },
  } as unknown as DataSources;
  return {
    sources,
    onClose,
    ...render(
      <QueryClientProvider client={client}>
        <DataSourcesContext.Provider value={sources}>
          <AuthContext.Provider value={{
            status: 'authenticated',
            user: { userId: 'local-admin', email: 'local@kb-labs.local', tenantId: 'local' },
            permissions: new Set(['*']),
            login: vi.fn(),
            logout: vi.fn(),
          }}>
            <ProjectContextProvider>
              <MarketplaceInstallDialog request={request} onClose={onClose} />
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    ),
  };
}

describe('Marketplace install review', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // case: S-182.15
  it('groups operations while retaining every declared value and the target identity', () => {
    render(<MarketplaceInstallReview request={{ kind: 'plugin', identity: '@example/plugin', name: 'Example',
      source: 'registry', version: '1.2.3', permissions: [
        'fs.read: /workspace/**', 'fs.read: /tmp/*', 'fs.write: /output/**',
        'env.read: HOME', 'platform.activity.publish', 'custom permission',
      ] }} projectName="Project A" projectId="project-a" />);
    expect(screen.getByText('Project A')).toBeDefined();
    expect(screen.getByText('project-a')).toBeDefined();
    const permissions = screen.getByRole('region', { name: 'Declared permissions' });
    const read = within(permissions).getByText('File read (fs.read)').closest('div');
    expect(read).not.toBeNull();
    expect(within(read!).getByText('/workspace/**')).toBeDefined();
    expect(within(read!).getByText('/tmp/*')).toBeDefined();
    for (const value of ['/output/**', 'HOME', 'platform.activity.publish', 'custom permission']) {
      expect(within(permissions).getByText(value)).toBeDefined();
    }
  });

  // case: S-433.6
  it('pre-flights /packages/plan for fresh Registry installs and sends the reviewed fingerprint and digest', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: {
          permissionsFingerprint: 'fp-fresh-1',
          targetDigest: 'sha512-fresh-1',
          requiresApproval: true,
          currentPermissions: [],
          nextPermissions: ['fs.read:src/**'],
          addedPermissions: ['fs.read:src/**'],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'content-type': 'application/json' } }));

    const onClose = vi.fn();
    renderDialog({
      kind: 'plugin',
      identity: '@kb-labs/demo-hello',
      name: 'Demo Hello',
      source: 'registry',
      trusted: true,
      version: '1.0.0',
      permissions: ['fs.read: src/**'],
    }, onClose);

    // Wait for authoritative plan pre-flight before confirming.
    const confirmBtn = screen.getByRole('button', { name: 'Confirm install' });
    await waitFor(() => expect(confirmBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/v1/plugins/plan', expect.objectContaining({ method: 'POST' }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/v1/plugins/install-from-registry', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('"permissionsFingerprint":"fp-fresh-1"'),
    }));
    expect(String((fetchMock.mock.calls[1]?.[1] as RequestInit)?.body)).toContain('"targetDigest":"sha512-fresh-1"');
  });

  // case: S-433.6
  it('supports MarketplaceUpdates upgrades without initial permissions by rendering authoritative diff gate', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: {
          permissionsFingerprint: 'fp-upd-1',
          targetDigest: 'sha512-upd-1',
          requiresApproval: true,
          currentPermissions: ['fs.read:src/**'],
          nextPermissions: ['fs.read:src/**', 'network.fetch:api.example.com'],
          addedPermissions: ['network.fetch:api.example.com'],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'content-type': 'application/json' } }));

    const onClose = vi.fn();
    renderDialog({
      kind: 'plugin',
      identity: '@kb-labs/demo-hello',
      name: 'Demo Hello',
      source: 'registry',
      trusted: true,
      version: '2.0.0',
      isUpdate: true,
    }, onClose);

    expect((await screen.findAllByText(/network\.fetch:api\.example\.com/)).length).toBeGreaterThan(0);
    const confirmBtn = screen.getByRole('button', { name: 'Confirm install' });
    expect(confirmBtn.hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(confirmBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(String((fetchMock.mock.calls[1]?.[1] as RequestInit)?.body)).toContain('"permissionsFingerprint":"fp-upd-1"');
    expect(String((fetchMock.mock.calls[1]?.[1] as RequestInit)?.body)).toContain('"targetDigest":"sha512-upd-1"');
  });

  // case: S-433.6
  it('surfaces broader server permissions during upgrade review and resets approval after 409 drift', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: {
          permissionsFingerprint: 'fp-broader',
          targetDigest: 'sha512-broader',
          requiresApproval: true,
          currentPermissions: ['fs.read:src/**'],
          nextPermissions: ['fs.read:src/**', 'shell.allow:bash'],
          addedPermissions: ['shell.allow:bash'],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: false,
        error: { message: 'Permissions drifted since review.' },
      }), { status: 409, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: {
          permissionsFingerprint: 'fp-broader-v2',
          targetDigest: 'sha512-broader-v2',
          requiresApproval: true,
          currentPermissions: ['fs.read:src/**'],
          nextPermissions: ['fs.read:src/**', 'shell.allow:bash', 'env.read:HOME'],
          addedPermissions: ['shell.allow:bash', 'env.read:HOME'],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const onClose = vi.fn();
    renderDialog({
      kind: 'plugin',
      identity: '@kb-labs/demo-hello',
      name: 'Demo Hello',
      source: 'registry',
      trusted: true,
      version: '2.0.0',
      previousPermissions: ['fs.read: src/**'],
      permissions: ['fs.read: src/**', 'env.read: HOME'],
    }, onClose);

    // Must display the broader server-returned permission before allowing confirmation.
    expect((await screen.findAllByText(/shell\.allow:bash/)).length).toBeGreaterThan(0);
    const confirmBtn = screen.getByRole('button', { name: 'Confirm install' });
    expect(confirmBtn.hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(confirmBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirmBtn);

    // After 409 drift, dialog reloads plan and clears approval checkbox.
    expect(await screen.findByText(/Permissions drifted since review\./)).toBeDefined();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect(confirmBtn.hasAttribute('disabled')).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });
});
