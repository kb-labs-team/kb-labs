/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { KBError, type DataSources, type PluginSettingsDocument, type ProjectPluginEntry } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '../../../providers/data-sources-provider';
import { ProjectContextProvider } from '../../../providers/project-context-provider';
import { AuthContext, type AuthState } from '../../../auth/auth-provider';
import { RegistryV2Context } from '../../../providers/registry-v2-provider';
import { PluginSettingsPage } from '../pages/plugin-settings-page';
import { resolvePluginSettingsTarget } from '../utils/plugin-settings-navigation';

function renderSettings(
  initialEntry: string,
  plugins: ProjectPluginEntry[],
  getPluginSettings: ReturnType<typeof vi.fn>,
  patchPluginSettings: ReturnType<typeof vi.fn>,
  opts: { registryLoading?: boolean } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sources = {
    projectPlugins: {
      listPlugins: vi.fn().mockResolvedValue(plugins),
      getPluginSettings,
      patchPluginSettings,
    },
  } as unknown as DataSources;

  const authState: AuthState = {
    status: 'authenticated',
    user: { userId: 'u-1', email: 'u@example.com', tenantId: 'local' },
    permissions: new Set(['*']),
    enforcePluginAccess: false,
    login: vi.fn(),
    logout: vi.fn(),
  };

  return render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={authState}>
        <RegistryV2Context.Provider
          value={{
            registry: { schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '', plugins: [] },
            registryUrl: '',
            refreshRegistry: async () => undefined,
            loading: opts.registryLoading ?? false,
            error: null,
            knownRoutes: [],
          }}
        >
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MemoryRouter initialEntries={[initialEntry]}>
                <Routes>
                  <Route path="/marketplace/settings" element={<PluginSettingsPage />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </RegistryV2Context.Provider>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

describe('PluginSettingsPage (ADR-0065)', () => {
  beforeEach(() => {
    localStorage.setItem('kb-studio-active-project', 'prj_1');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });

  // cases: S-417.1, S-417.5
  it('resolves custom studio.settings pageId with query params and /marketplace/settings route', () => {
    expect(
      resolvePluginSettingsTarget(
        '@kb-labs/agents',
        { mode: 'custom', pageId: 'agent.overview', query: { view: 'settings' }, canEditProject: true, canEditUser: false },
        [{ pluginId: '@kb-labs/agents', pages: [{ id: 'agent.overview', route: '/p/agent' }] }],
      ),
    ).toBe('/p/agent?view=settings');

    expect(
      resolvePluginSettingsTarget(
        '@kb-labs/commit',
        { mode: 'schema', canEditProject: false, canEditUser: true },
        [],
      ),
    ).toBe('/marketplace/settings?pluginId=%40kb-labs%2Fcommit&scope=user');
  });

  // cases: S-417.2, S-417.3, S-417.6
  it('renders grouped sections, tabs for admin, floating save bar, resets inherited field, and handles 409 conflict', async () => {
    const doc: PluginSettingsDocument = {
      pluginId: '@kb-labs/commit',
      projectId: 'prj_1',
      configSection: 'commit',
      scope: 'project',
      schemaMode: 'json-schema',
      schema: {
        type: 'object',
        properties: {
          llm: {
            type: 'object',
            properties: {
              temperature: { type: 'number', title: 'Temperature', minimum: 0, maximum: 2 },
            },
          },
          git: {
            type: 'object',
            properties: {
              autoStage: { type: 'boolean', title: 'Auto stage' },
              protectedBranches: { type: 'array', title: 'Protected branches', items: { type: 'string' } },
            },
          },
        },
      },
      values: { 'llm.temperature': 0.5 },
      effectiveValues: { llm: { temperature: 0.5 }, git: { autoStage: false, protectedBranches: ['main'] } },
      provenance: {
        'llm.temperature': { layer: 'project' },
        'git.autoStage': { layer: 'manifest' },
        'git.protectedBranches': { layer: 'platform' },
      },
      revision: 'rev-1',
      userOverridable: ['llm.temperature'],
    };

    const getPluginSettings = vi.fn().mockResolvedValue(doc);
    const patchPluginSettings = vi.fn().mockRejectedValueOnce(
      new KBError('KB_CONFIG_CONFLICT', 'Settings changed by another user.', 409),
    ).mockResolvedValueOnce({ ...doc, revision: 'rev-2' });

    renderSettings(
      '/marketplace/settings?pluginId=%40kb-labs%2Fcommit',
      [
        {
          id: '@kb-labs/commit',
          version: '1.0.0',
          source: 'workspace',
          enabled: true,
          scope: 'project',
          settingsMeta: { mode: 'schema', canEditProject: true, canEditUser: true, hasUserOverridable: true },
        },
      ],
      getPluginSettings,
      patchPluginSettings,
    );

    await waitFor(() => expect(screen.getByText('Project settings')).toBeDefined());
    expect(screen.getByText('My preferences')).toBeDefined();
    await waitFor(() => expect(screen.getByText('main')).toBeDefined());
    expect(screen.getByText('AI & Model')).toBeDefined();
    expect(screen.getByText('Git & Safety')).toBeDefined();
    expect(screen.getByText('Reset to inherited')).toBeDefined();
    expect(screen.getByText('Inherited from platform')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();

    // Edit reveals floating save bar; saving triggers 409 conflict banner
    const addInput = screen.getByPlaceholderText('Add value…');
    fireEvent.change(addInput, { target: { value: 'release/*' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(screen.getByText('Settings changed by another user.')).toBeDefined());
    expect(screen.getByRole('button', { name: 'Reload latest' })).toBeDefined();
    expect(patchPluginSettings).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'prj_1',
      pluginId: '@kb-labs/commit',
      scope: 'project',
      expectedRevision: 'rev-1',
      set: { 'git.protectedBranches': ['main', 'release/*'] },
    }));
  });

  // cases: S-418.1, S-417.5
  it('shows only My preferences for developer without querying project scope', async () => {
    const getPluginSettings = vi.fn().mockResolvedValue({
      pluginId: '@kb-labs/commit',
      projectId: 'prj_1',
      configSection: 'commit',
      scope: 'user',
      schemaMode: 'json-schema',
      schema: {
        type: 'object',
        properties: {
          llm: { type: 'object', properties: { temperature: { type: 'number', title: 'Temperature' } } },
        },
      },
      values: {},
      effectiveValues: { llm: { temperature: 0.2 } },
      provenance: { 'llm.temperature': { layer: 'manifest' } },
      revision: 'u-rev-1',
      userOverridable: ['llm.temperature'],
    } satisfies PluginSettingsDocument);

    renderSettings(
      '/marketplace/settings?pluginId=%40kb-labs%2Fcommit',
      [
        {
          id: '@kb-labs/commit',
          version: '1.0.0',
          source: 'workspace',
          enabled: true,
          scope: 'project',
          settingsMeta: { mode: 'schema', canEditProject: false, canEditUser: true, hasUserOverridable: true },
        },
      ],
      getPluginSettings,
      vi.fn(),
    );

    await waitFor(() => expect(screen.getByText('Temperature')).toBeDefined());
    expect(screen.queryByText('Project settings')).toBeNull();
    expect(getPluginSettings).toHaveBeenCalledTimes(1);
    expect(getPluginSettings).toHaveBeenCalledWith('prj_1', '@kb-labs/commit', 'user');
  });

  // cases: S-417.4
  it('renders zod-json-editor fallback mode for Zod-only plugins', async () => {
    const getPluginSettings = vi.fn().mockResolvedValue({
      pluginId: '@kb-labs/custom',
      projectId: 'prj_1',
      configSection: 'custom',
      scope: 'project',
      schemaMode: 'zod-json-editor',
      schema: null,
      values: { mode: 'strict' },
      effectiveValues: { mode: 'strict' },
      provenance: {},
      revision: 'z-rev-1',
      userOverridable: [],
    } satisfies PluginSettingsDocument);

    renderSettings(
      '/marketplace/settings?pluginId=%40kb-labs%2Fcustom',
      [
        {
          id: '@kb-labs/custom',
          version: '1.0.0',
          source: 'workspace',
          enabled: true,
          scope: 'project',
          settingsMeta: { mode: 'schema', canEditProject: true, canEditUser: false },
        },
      ],
      getPluginSettings,
      vi.fn(),
    );

    await waitFor(() => expect(screen.getByLabelText('Plugin settings JSON')).toBeDefined());
    expect(screen.getByText(/validates settings with a runtime schema/i)).toBeDefined();
  });

  // cases: S-417.2
  it('loads settings authoritatively with humanized h1 title when registry and plugin list have no entry', async () => {
    const getPluginSettings = vi.fn().mockResolvedValue({
      pluginId: '@kb-labs/commit',
      projectId: 'prj_1',
      configSection: 'commit',
      scope: 'project',
      schemaMode: 'json-schema',
      schema: {
        type: 'object',
        properties: {
          llm: { type: 'object', properties: { temperature: { type: 'number', title: 'Temperature' } } },
        },
      },
      values: {},
      effectiveValues: { llm: { temperature: 0.2 } },
      provenance: { 'llm.temperature': { layer: 'manifest' } },
      revision: 'rev-fallback',
      userOverridable: ['llm.temperature'],
    } satisfies PluginSettingsDocument);

    renderSettings(
      '/marketplace/settings?pluginId=%40kb-labs%2Fcommit',
      [],
      getPluginSettings,
      vi.fn(),
    );

    await waitFor(() => expect(screen.getByText('Temperature')).toBeDefined());
    expect(screen.getByRole('heading', { level: 1, name: 'Commit' })).toBeDefined();
    expect(screen.queryByText(/do not have permission/i)).toBeNull();
    expect(getPluginSettings).toHaveBeenCalledWith('prj_1', '@kb-labs/commit', 'project');
  });

  // cases: S-417.2
  it('shows skeleton while registry is still loading and metadata is unavailable', async () => {
    const getPluginSettings = vi.fn();
    const { container } = renderSettings(
      '/marketplace/settings?pluginId=%40kb-labs%2Fcommit',
      [],
      getPluginSettings,
      vi.fn(),
      { registryLoading: true },
    );

    expect(container.querySelector('[data-ui="skeleton"]')).not.toBeNull();
    expect(screen.queryByText(/do not have permission/i)).toBeNull();
    expect(getPluginSettings).not.toHaveBeenCalled();
  });

  // cases: S-417.5
  it('shows Settings unavailable warning only after API returns 403', async () => {
    const getPluginSettings = vi.fn().mockRejectedValue(
      new KBError('KB_FORBIDDEN', 'Access denied.', 403),
    );

    renderSettings(
      '/marketplace/settings?pluginId=%40kb-labs%2Fcommit',
      [],
      getPluginSettings,
      vi.fn(),
    );

    await waitFor(() => expect(screen.getByText('Settings unavailable')).toBeDefined());
    expect(screen.getByText('Access denied.')).toBeDefined();
  });

  // cases: S-461.1, S-464.7
  it('renders Automations block with connected triggers and + Connect workflow link when plugin has dependent triggers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          triggers: [
            {
              subscriptionId: 'sub_1',
              name: 'Deploy production',
              event: 'release.promoted',
              enabled: true,
              workflowRef: 'deploy-prod',
            },
          ],
          count: 1,
          hasEvents: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const getPluginSettings = vi.fn().mockResolvedValue({
      pluginId: '@kb-labs/release',
      projectId: 'prj_1',
      configSection: 'release',
      scope: 'project',
      schemaMode: 'json-schema',
      schema: {
        type: 'object',
        properties: {
          general: {
            type: 'object',
            properties: {
              dryRun: { type: 'boolean', title: 'Dry run' },
            },
          },
        },
      },
      values: {},
      effectiveValues: { general: { dryRun: false } },
      provenance: { 'general.dryRun': { layer: 'manifest' } },
      revision: 'rev-rel-1',
      userOverridable: [],
    } satisfies PluginSettingsDocument);

    try {
      renderSettings(
        '/marketplace/settings?pluginId=%40kb-labs%2Frelease',
        [
          {
            id: '@kb-labs/release',
            version: '1.0.0',
            source: 'workspace',
            enabled: true,
            scope: 'project',
            settingsMeta: { mode: 'schema', canEditProject: true, canEditUser: false },
          },
        ],
        getPluginSettings,
        vi.fn(),
      );

      await waitFor(() => expect(screen.getByText('Automations')).toBeDefined());
      expect(screen.getByText('Deploy production')).toBeDefined();
      expect(screen.getByText('release.promoted')).toBeDefined();
      const connectLink = screen.getByRole('link', { name: '+ Connect workflow' });
      expect(connectLink.getAttribute('href')).toBe(
        '/p/workflows/triggers?source=plugin:%40kb-labs%2Frelease&create=1',
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
