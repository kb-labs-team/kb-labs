/** @vitest-environment jsdom */
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UIMessage } from '@kb-labs/studio-ui-kit';
import { createDataSources, type DataSources } from '@kb-labs/studio-data-client';
import { Route, Routes } from 'react-router-dom';
import { _setAuthClientForTesting } from '../auth/shared-client';
import { AuthContext, type AuthState } from '../auth/auth-provider';
import { SettingsProvider, useSettings } from '../providers/settings-provider';
import {
  CloudOutageFallbackDialog,
  ExecutionSettings,
} from '../modules/settings/components/execution-settings';
import {
  PermissionDiffGate,
  PluginTrustMatrixNotice,
  computePermissionDiff,
} from '../modules/plugins/components/permission-diff-gate';
import { MarketplaceInstallDialog } from '../modules/plugins/components/marketplace-install-dialog';
import { RegistryPackageDetailPage } from '../modules/plugins/pages/registry-package-detail-page';
import { DEFAULT_NODE_AGENT_PROMPT, NodesAdminPage } from '../modules/admin/nodes-admin-page';
import { DataSourcesContext } from '../providers/data-sources-provider';
import { ProjectContextProvider } from '../providers/project-context-provider';

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function makeAdminAuth(): AuthState {
  return {
    status: 'authenticated',
    user: { userId: 'u-1', email: 'admin@kb.local', tenantId: 't-1' },
    permissions: new Set(['*']),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

function SettingsProbe() {
  const { settings, updateSettings, resetSettings, importSettings } = useSettings();
  return (
    <div>
      <span data-testid="default-mode">{settings.execution.defaultMode}</span>
      <span data-testid="overrides">{JSON.stringify(settings.execution.projectOverrides)}</span>
      <button
        type="button"
        onClick={() => updateSettings({
          execution: {
            defaultMode: 'local-only',
            projectOverrides: { 'prj-alpha': 'prefer-cloud' },
          },
        })}
      >
        apply-custom
      </button>
      <button
        type="button"
        onClick={() => importSettings(JSON.stringify({
          appearance: { theme: 'dark', locale: 'en' },
          execution: {
            defaultMode: 'prefer-cloud',
            projectOverrides: { 'prj-beta': 'local-only', 'bad-mode': 'invalid' },
          },
        }))}
      >
        import-valid
      </button>
      <button type="button" onClick={() => resetSettings()}>
        reset-all
      </button>
    </div>
  );
}

describe('S-421 & S-425 — Studio execution residency, nodes admin, and plugin trust', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    _setAuthClientForTesting(null);
    vi.restoreAllMocks();
  });

  // case: S-425.1
  it('defaults execution residency to prefer-local and preserves valid overrides across save/import/reset', () => {
    const first = render(
      <SettingsProvider>
        <SettingsProbe />
      </SettingsProvider>,
    );
    expect(screen.getByTestId('default-mode').textContent).toBe('prefer-local');
    expect(screen.getByTestId('overrides').textContent).toBe('{}');

    fireEvent.click(screen.getByText('apply-custom'));
    expect(screen.getByTestId('default-mode').textContent).toBe('local-only');
    expect(screen.getByTestId('overrides').textContent).toBe('{"prj-alpha":"prefer-cloud"}');

    const stored = JSON.parse(localStorage.getItem('kb-studio-settings') ?? '{}');
    expect(stored.execution).toEqual({
      defaultMode: 'local-only',
      projectOverrides: { 'prj-alpha': 'prefer-cloud' },
    });
    first.unmount();

    // Reload from localStorage
    render(
      <SettingsProvider>
        <SettingsProbe />
      </SettingsProvider>,
    );
    expect(screen.getByTestId('default-mode').textContent).toBe('local-only');
    expect(screen.getByTestId('overrides').textContent).toBe('{"prj-alpha":"prefer-cloud"}');

    // Import validates execution residency and drops invalid override values
    fireEvent.click(screen.getByText('import-valid'));
    expect(screen.getByTestId('default-mode').textContent).toBe('prefer-cloud');
    expect(screen.getByTestId('overrides').textContent).toBe('{"prj-beta":"local-only"}');

    // Reset restores prefer-local default
    fireEvent.click(screen.getByText('reset-all'));
    expect(screen.getByTestId('default-mode').textContent).toBe('prefer-local');
    expect(screen.getByTestId('overrides').textContent).toBe('{}');
  });

  // case: S-425.1
  it('renders local-only hard lock notice mentioning zero cloud sync and .kb/kb.config.local.jsonc exclusion without Space jargon', () => {
    const { container } = render(
      <SettingsProvider>
        <ExecutionSettings
          projects={[{ id: 'prj-1', name: 'Core API' }]}
        />
      </SettingsProvider>,
    );

    const localOnly = screen.getByLabelText(/Local only/i);
    fireEvent.click(localOnly);

    expect(screen.getByText(/kb\.config\.local\.jsonc/i)).toBeDefined();
    expect(screen.getByText(/No cloud registration, sync, or telemetry/i)).toBeDefined();
    expect(container.textContent).not.toMatch(/\bSpaces?\b/i);
  });

  // case: S-425.1
  it('loads authoritative project executionResidency, persists PATCH changes to backend, and surfaces errors without faking local-only enforcement', async () => {
    const errorSpy = vi.spyOn(UIMessage, 'error').mockImplementation(() => ({}) as ReturnType<typeof UIMessage.error>);
    const mockFetch = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (path === '/v1/projects/prj-alpha/execution-residency' && init?.method === 'PATCH') {
        return { executionResidency: 'local-only' };
      }
      if (path === '/v1/projects/prj-beta/execution-residency' && init?.method === 'PATCH') {
        throw new Error('Backend rejected residency change');
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    const sources = {
      projects: {
        listProjects: vi.fn().mockResolvedValue([
          { id: 'prj-alpha', name: 'Alpha', executionResidency: 'prefer-cloud' },
          { id: 'prj-beta', name: 'Beta' },
        ]),
      },
    } as unknown as DataSources;

    render(
      <SettingsProvider>
        <DataSourcesContext.Provider value={sources}>
          <ExecutionSettings />
        </DataSourcesContext.Provider>
      </SettingsProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Alpha')).toBeDefined();
      expect(screen.getByText('Beta')).toBeDefined();
    });

    const alphaSelect = screen.getByRole('combobox', { name: 'Execution mode for Alpha' });
    const betaSelect = screen.getByRole('combobox', { name: 'Execution mode for Beta' });
    const alphaRoot = alphaSelect.closest('.ant-select')!;
    const betaRoot = betaSelect.closest('.ant-select')!;

    // Authoritative DTO value is shown for Alpha; Beta falls back cleanly to default inherit
    await waitFor(() => {
      expect(alphaRoot.querySelector('.ant-select-selection-item')?.textContent).toBe('Prefer cloud');
    });
    expect(betaRoot.querySelector('.ant-select-selection-item')?.textContent).toBe('Default (Prefer local)');

    // Persists valid change via PATCH /v1/projects/:id/execution-residency
    fireEvent.mouseDown(alphaSelect);
    const alphaOptions = await screen.findAllByTitle('Local only');
    fireEvent.click(alphaOptions.at(-1)!);
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/v1/projects/prj-alpha/execution-residency',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ executionResidency: 'local-only' }),
        },
      );
    });
    await waitFor(() => {
      expect(alphaRoot.querySelector('.ant-select-selection-item')?.textContent).toBe('Local only');
    });

    // Failed backend PATCH surfaces UIMessage.error and does NOT pretend local-only is saved
    fireEvent.mouseDown(betaSelect);
    const betaOptions = await screen.findAllByTitle('Local only');
    fireEvent.click(betaOptions.at(-1)!);
    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Backend rejected residency change'),
      );
    });
    expect(betaRoot.querySelector('.ant-select-selection-item')?.textContent).toBe('Default (Prefer local)');
    const stored = JSON.parse(localStorage.getItem('kb-studio-settings') ?? '{}');
    expect(stored.execution?.projectOverrides?.['prj-beta']).toBeUndefined();

    // Selecting Default on a project with a host-persisted residency clears it via PATCH { executionResidency: null }
    mockFetch.mockClear();
    fireEvent.mouseDown(alphaSelect);
    await waitFor(() => {
      expect(alphaSelect.getAttribute('aria-expanded')).toBe('true');
    });
    const inheritOptions = await screen.findAllByTitle('Default (Prefer local)');
    const visibleInheritOption = inheritOptions.find((el) => el.closest('.ant-select-dropdown') && !el.closest('.ant-select-dropdown-hidden'));
    expect(visibleInheritOption).toBeDefined();
    fireEvent.click(visibleInheritOption!);
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/v1/projects/prj-alpha/execution-residency',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ executionResidency: null }),
        },
      );
    });
    await waitFor(() => {
      expect(alphaRoot.querySelector('.ant-select-selection-item')?.textContent).toBe('Default (Prefer local)');
    });
    const afterInheritStored = JSON.parse(localStorage.getItem('kb-studio-settings') ?? '{}');
    expect(afterInheritStored.execution?.projectOverrides?.['prj-alpha']).toBeUndefined();
  });

  // case: S-425.2
  it('prompts explicitly on cloud outage and never falls back silently', () => {
    const onRunLocally = vi.fn();
    const onCancel = vi.fn();

    render(
      <CloudOutageFallbackDialog
        open
        projectName="Core API"
        onRunLocally={onRunLocally}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText('Cloud unreachable — run locally?')).toBeDefined();
    expect(onRunLocally).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onRunLocally).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Run locally' }));
    expect(onRunLocally).toHaveBeenCalledTimes(1);
  });

  // case: S-425.3
  it('computes permission diff, renders trust matrix disclosure, and gates plugin update confirmation on approval', () => {
    const diff = computePermissionDiff(
      ['fs.read: /workspace/**', 'env.read: HOME'],
      ['fs.read: /workspace/**', 'net.outbound: api.example.com'],
    );
    expect(diff).toEqual({
      added: ['net.outbound: api.example.com'],
      removed: ['env.read: HOME'],
      unchanged: ['fs.read: /workspace/**'],
    });

    const onApprovalChange = vi.fn();
    const { rerender } = render(
      <>
        <PluginTrustMatrixNotice />
        <PermissionDiffGate
          previousPermissions={['fs.read: /workspace/**']}
          nextPermissions={['fs.read: /workspace/**', 'net.outbound: api.example.com']}
          approved={false}
          onApprovalChange={onApprovalChange}
        />
      </>,
    );

    expect(screen.getByText(/OS cell containment/i)).toBeDefined();
    expect(screen.getByText(/same browser origin/i)).toBeDefined();
    expect(screen.getByText(/net\.outbound: api\.example\.com/)).toBeDefined();

    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);
    expect(onApprovalChange).toHaveBeenCalledWith(true);

    const sources = createDataSources({ mode: 'mock', baseUrl: '/api/v1' });
    rerender(
      <QueryClientProvider client={createQueryClient()}>
        <AuthContext.Provider value={makeAdminAuth()}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MarketplaceInstallDialog
                request={{
                  kind: 'adapter',
                  identity: '@kb-labs/adapter-test',
                  name: 'Test Adapter',
                  version: '2.0.0',
                  source: 'registry',
                  trusted: true,
                  permissions: ['fs.read: /workspace/**', 'net.outbound: api.example.com'],
                }}
                previousPermissions={['fs.read: /workspace/**']}
                onClose={vi.fn()}
              />
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    const confirmBtn = screen.getByRole('button', { name: 'Confirm install' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole('checkbox'));
    expect(confirmBtn.disabled).toBe(false);

    // Changing target version resets approval immediately (keyed by identity@version)
    rerender(
      <QueryClientProvider client={createQueryClient()}>
        <AuthContext.Provider value={makeAdminAuth()}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MarketplaceInstallDialog
                request={{
                  kind: 'adapter',
                  identity: '@kb-labs/adapter-test',
                  name: 'Test Adapter',
                  version: '2.1.0',
                  source: 'registry',
                  trusted: true,
                  permissions: ['fs.read: /workspace/**', 'net.outbound: api.example.com'],
                }}
                previousPermissions={['fs.read: /workspace/**']}
                onClose={vi.fn()}
              />
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    const nextCheckbox = screen.getByRole('checkbox') as HTMLInputElement;
    expect(nextCheckbox.checked).toBe(false);
    expect((screen.getByRole('button', { name: 'Confirm install' }) as HTMLButtonElement).disabled).toBe(true);

    // Returning to the previously approved version (2.0.0) MUST require re-checking approval
    rerender(
      <QueryClientProvider client={createQueryClient()}>
        <AuthContext.Provider value={makeAdminAuth()}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MarketplaceInstallDialog
                request={{
                  kind: 'adapter',
                  identity: '@kb-labs/adapter-test',
                  name: 'Test Adapter',
                  version: '2.0.0',
                  source: 'registry',
                  trusted: true,
                  permissions: ['fs.read: /workspace/**', 'net.outbound: api.example.com'],
                }}
                previousPermissions={['fs.read: /workspace/**']}
                onClose={vi.fn()}
              />
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    const returnedCheckbox = screen.getByRole('checkbox') as HTMLInputElement;
    expect(returnedCheckbox.checked).toBe(false);
    expect((screen.getByRole('button', { name: 'Confirm install' }) as HTMLButtonElement).disabled).toBe(true);

    // Approve 2.0.0, close dialog (request=null), and reopen 2.0.0 -> approval must be reset
    fireEvent.click(returnedCheckbox);
    expect((screen.getByRole('button', { name: 'Confirm install' }) as HTMLButtonElement).disabled).toBe(false);

    rerender(
      <QueryClientProvider client={createQueryClient()}>
        <AuthContext.Provider value={makeAdminAuth()}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MarketplaceInstallDialog
                request={null}
                previousPermissions={['fs.read: /workspace/**']}
                onClose={vi.fn()}
              />
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    rerender(
      <QueryClientProvider client={createQueryClient()}>
        <AuthContext.Provider value={makeAdminAuth()}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MarketplaceInstallDialog
                request={{
                  kind: 'adapter',
                  identity: '@kb-labs/adapter-test',
                  name: 'Test Adapter',
                  version: '2.0.0',
                  source: 'registry',
                  trusted: true,
                  permissions: ['fs.read: /workspace/**', 'net.outbound: api.example.com'],
                }}
                previousPermissions={['fs.read: /workspace/**']}
                onClose={vi.fn()}
              />
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    const reopenedCheckbox = screen.getByRole('checkbox') as HTMLInputElement;
    expect(reopenedCheckbox.checked).toBe(false);
    expect((screen.getByRole('button', { name: 'Confirm install' }) as HTMLButtonElement).disabled).toBe(true);
  });

  // case: S-425.3
  it('wires previousPermissions into PermissionDiffGate on registry package update', async () => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/v1/plugins/plan')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          currentPermissions?: string[];
          nextPermissions?: string[];
        };
        const currentPermissions = body.currentPermissions ?? [];
        const nextPermissions = body.nextPermissions ?? [];
        expect(currentPermissions).toEqual(['fs.read: /workspace/**']);
        const prevSet = new Set(currentPermissions);
        const addedPermissions = nextPermissions.filter((perm) => !prevSet.has(perm));
        return new Response(JSON.stringify({
          ok: true,
          data: {
            currentPermissions,
            nextPermissions,
            addedPermissions,
            removedPermissions: [],
            permissionsFingerprint: 'fp-demo-2',
            requiresApproval: addedPermissions.length > 0,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));
    const installPlugin = vi.fn().mockResolvedValue({});
    const sources = {
      projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]) },
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([
          {
            id: '@kb-labs/demo',
            version: '1.0.0',
            source: 'registry',
            primaryKind: 'plugin',
            enabled: true,
            scope: 'project',
          },
        ]),
      },
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({
          manifests: [
            {
              pluginId: '@kb-labs/demo',
              pluginRoot: '/plugins/demo',
              source: 'registry',
              manifest: {
                schema: 'kb.plugin/3',
                id: '@kb-labs/demo',
                version: '1.0.0',
                permissions: { fs: { read: ['/workspace/**'] } },
              },
            },
          ],
        }),
      },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([]),
      },
      marketplaceRegistry: {
        getPackage: vi.fn().mockResolvedValue({
          name: 'demo',
          authorHandle: 'kb-labs',
          primaryKind: 'plugin',
          meta: {
            name: 'Demo',
            identity: '@kb-labs/demo',
            version: '2.0.0',
            permissions: ['fs.read: /workspace/**', 'net.outbound: api.example.com'],
          },
          versions: [
            { version: '2.0.0', publishedAt: '2026-02-01', integrity: 'sha512-new' },
            { version: '1.0.0', publishedAt: '2026-01-01', integrity: 'sha512-old' },
          ],
        }),
        getStatus: vi.fn().mockResolvedValue({ trustedInstallAvailable: true }),
        installPlugin,
        installAdapter: vi.fn(),
      },
    } as unknown as DataSources;

    render(
      <QueryClientProvider client={createQueryClient()}>
        <AuthContext.Provider value={makeAdminAuth()}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/marketplace/registry/kb-labs/demo']}>
                <Routes>
                  <Route path="/marketplace/registry/:handle/:name" element={<RegistryPackageDetailPage />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    const updateButton = await screen.findByRole('button', { name: 'Update plugin' });
    await waitFor(() => expect(updateButton.hasAttribute('disabled')).toBe(false));
    fireEvent.click(updateButton);

    await waitFor(() => {
      expect(screen.getByText('+ net.outbound: api.example.com')).toBeDefined();
    });
    expect(screen.queryByText('+ fs.read: /workspace/**')).toBeNull();

    const confirmBtn = screen.getByRole('button', { name: 'Confirm install' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole('checkbox'));
    expect(confirmBtn.disabled).toBe(false);
    vi.unstubAllGlobals();
  });

  // case: S-421.1
  it('renders Nodes pool health, hardware passport, project assignment, drain action, and secret-free onboarding', async () => {
    const mockFetch = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (path === '/hosts' && (!init?.method || init.method === 'GET')) {
        return {
          hosts: [
            {
              hostId: 'host_1',
              name: 'gpu-node-01',
              status: 'online',
              projectIds: ['prj-alpha'],
              hardware: {
                cpuCores: 16,
                ramGb: 64,
                diskGb: 512,
                gpu: 'NVIDIA L4',
                runtimes: ['docker', 'podman'],
              },
            },
            {
              hostId: 'host_2',
              name: 'cpu-node-02',
              status: 'draining',
              projectIds: [],
            },
            {
              hostId: 'host_3',
              name: 'backup-node-03',
              status: 'offline',
              projectIds: [],
            },
          ],
        };
      }
      if (path === '/hosts/onboarding') {
        return {
          tokenEnvCommand: 'export KB_ENROLL_TOKEN="<paste-single-use-token>"',
          agentPrompt: 'Enroll this host using $KB_ENROLL_TOKEN and kbl_enroll_SHOULD_BE_REDACTED.',
          docsUrl: '/docs/guides/execution-nodes',
        };
      }
      if (path === '/hosts/host_1/drain' && init?.method === 'POST') {
        return { ok: true, status: 'draining' };
      }
      if (path === '/hosts/host_1/projects' && init?.method === 'PATCH') {
        return { ok: true };
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <NodesAdminPage projects={[{ id: 'prj-alpha', name: 'Alpha' }, { id: 'prj-beta', name: 'Beta' }]} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('gpu-node-01')).toBeDefined();
    });

    expect(screen.getByText('16 CPU')).toBeDefined();
    expect(screen.getByText('64 GB RAM')).toBeDefined();
    expect(screen.getByText('512 GB Disk')).toBeDefined();
    expect(screen.getByText('NVIDIA L4')).toBeDefined();
    expect(screen.getByText(/docker, podman/)).toBeDefined();
    // Human project name resolved alongside monospace ID sublabel
    expect(screen.getByText('Alpha')).toBeDefined();
    expect(screen.getByText('prj-alpha')).toBeDefined();
    expect(container.textContent).not.toMatch(/\bSpaces?\b/i);
    expect(container.textContent).not.toMatch(/Sleep\/Wake/i);

    // Open onboarding drawer via the primary Connect node CTA
    fireEvent.click(screen.getByRole('button', { name: /Connect node/i }));

    // Copy token env & prompt — NEVER embed any raw kbl_enroll_* token
    fireEvent.click(await screen.findByRole('button', { name: 'Copy token env' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'export KB_ENROLL_TOKEN="<paste-single-use-token>"',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy prompt for Agent' }));
    const promptArg = vi.mocked(navigator.clipboard.writeText).mock.calls[1]?.[0] ?? '';
    expect(promptArg).toContain('$KB_ENROLL_TOKEN');
    expect(promptArg).not.toContain('kbl_enroll_');

    // Close onboarding drawer so table Drain confirmation is clear
    const closeBtn = document.querySelector('.ant-drawer-close') as HTMLElement | null;
    if (closeBtn) fireEvent.click(closeBtn);

    // Drain online node via UIConfirmModal
    const drainButtons = screen.getAllByRole('button', { name: 'Drain' });
    fireEvent.click(drainButtons[0]!);
    const confirmButtons = await screen.findAllByRole('button', { name: 'Drain' });
    fireEvent.click(confirmButtons.at(-1)!);
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith('/hosts/host_1/drain', { method: 'POST' });
    });
  }, 30_000);

  // case: S-421.1
  it('renders canonical Gateway hardware passport (memoryMb, structured gpu), onboarding tokenEnvSnippet/enrollCommand, and issues single-use tokens without leaking secrets', async () => {
    const issuedSecret = 'kbl_enroll_SecretToken123456';
    const mockFetch = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (path === '/hosts' && (!init?.method || init.method === 'GET')) {
        return {
          hosts: [
            {
              hostId: 'host_gpu_1',
              name: 'a10g-node-01',
              status: 'online',
              hardware: {
                cpuCores: 32,
                memoryMb: 65536,
                diskGb: 1024,
                gpu: {
                  vendor: 'NVIDIA',
                  model: 'A10G',
                  vramMb: 24576,
                  count: 1,
                },
                runtimes: ['docker', 'kata'],
              },
            },
            {
              hostId: 'host_gpu_2',
              name: 'h100-node-02',
              status: 'online',
              hardware: {
                cpuCores: 64,
                memoryMb: 131072,
                diskGb: 2048,
                gpu: {
                  vendor: 'NVIDIA',
                  model: 'H100',
                  vramMb: 81920,
                  count: 4,
                },
                runtimes: ['docker'],
              },
            },
          ],
        };
      }
      if (path === '/hosts/onboarding') {
        return {
          tokenEnvSnippet: 'export KB_ENROLL_TOKEN="<paste-single-use-token>"',
          enrollCommand: 'kb-node enroll --gateway "https://gw.example.com" --namespace "ns-1"',
          agentPrompt: 'Enroll this host using $KB_ENROLL_TOKEN and never embed raw tokens.',
          docsUrl: '/docs/nodes/enroll',
        };
      }
      if (path === '/hosts/enrollments' && init?.method === 'POST') {
        return {
          token: issuedSecret,
          namespaceId: 'ns-1',
          expiresAt: Date.now() + 15 * 60 * 1000,
        };
      }
      return {};
    });
    _setAuthClientForTesting({
      fetch: <T = unknown>(path: string, init?: RequestInit) => mockFetch(path, init) as Promise<T>,
    });

    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <NodesAdminPage projects={[]} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('a10g-node-01')).toBeDefined();
    });

    // Canonical memoryMb & structured gpu render cleanly (no React object crash)
    expect(screen.getByText('64 GB RAM')).toBeDefined();
    expect(screen.getByText('NVIDIA A10G (24 GB)')).toBeDefined();
    expect(screen.getByText('128 GB RAM')).toBeDefined();
    expect(screen.getByText('4× NVIDIA H100 (80 GB)')).toBeDefined();

    // Open onboarding drawer
    fireEvent.click(screen.getByRole('button', { name: /Connect node/i }));

    // Issue single-use token via POST /hosts/enrollments
    fireEvent.click(await screen.findByRole('button', { name: 'Issue single-use token' }));
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith('/hosts/enrollments', {
        method: 'POST',
        body: JSON.stringify({}),
      });
    });

    // Masked confirmation shown; raw secret NEVER rendered in DOM or drawer portal
    await waitFor(() => {
      expect(document.body.textContent).toContain('kbl_enroll_••••');
    });
    expect(container.textContent).not.toContain(issuedSecret);
    expect(document.body.textContent).not.toContain(issuedSecret);

    // Copy token env copies the issued env assignment
    fireEvent.click(screen.getByRole('button', { name: 'Copy token env' }));
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
      `export KB_ENROLL_TOKEN="${issuedSecret}"`,
    );

    // Agent prompt remains 100% secret-free and default prompt avoids --token argv flag
    fireEvent.click(screen.getByRole('button', { name: 'Copy prompt for Agent' }));
    const copiedPrompt = vi.mocked(navigator.clipboard.writeText).mock.calls.at(-1)?.[0] ?? '';
    expect(copiedPrompt).toContain('$KB_ENROLL_TOKEN');
    expect(copiedPrompt).not.toContain('kbl_enroll_');
    expect(DEFAULT_NODE_AGENT_PROMPT).toContain('KB_ENROLL_TOKEN');
    expect(DEFAULT_NODE_AGENT_PROMPT).not.toContain('--token');

    // Switch segmented mode to Terminal / CLI and verify enrollCommand is rendered and copyable
    fireEvent.click(screen.getByText('Terminal / CLI'));
    expect(
      await screen.findByText('kb-node enroll --gateway "https://gw.example.com" --namespace "ns-1"'),
    ).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Copy enroll command' }));
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
      'kb-node enroll --gateway "https://gw.example.com" --namespace "ns-1"',
    );
  }, 30_000);
});
