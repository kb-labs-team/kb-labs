/**
 * @vitest-environment jsdom
 *
 * ProjectPluginsPage (stage 6, second slice): uses the active project, lists its
 * plugins, and toggles enable/disable — all through the injected
 * ProjectPluginsDataSource, never touching `.kb/marketplace.lock` directly.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { KBError } from '@kb-labs/studio-data-client';
import type { DataSources, ProjectPluginEntry } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '../../../providers/data-sources-provider';
import { ProjectContextProvider } from '../../../providers/project-context-provider';
import { InstalledPlugins } from '../../plugins/components/installed-plugins';

function makePlugin(overrides: Partial<ProjectPluginEntry> = {}): ProjectPluginEntry {
  return {
    id: '@kb-labs/commit',
    version: '1.0.0',
    source: 'workspace',
    primaryKind: 'plugin',
    provides: ['plugin'],
    enabled: true,
    scope: 'project',
    ...overrides,
  };
}

function renderPage(sources: Partial<DataSources>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DataSourcesContext.Provider value={sources as DataSources}>
        <ProjectContextProvider><InstalledPlugins /></ProjectContextProvider>
      </DataSourcesContext.Provider>
    </QueryClientProvider>,
  );
}

describe('ProjectPluginsPage', () => {
  beforeEach(() => {
    localStorage.setItem('kb-studio-active-project', 'prj_1');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });

  it('uses the active project and lists its plugins', async () => {
    const listPlugins = vi.fn().mockResolvedValue([makePlugin({ id: '@kb-labs/review', enabled: false })]);
    renderPage({
      projectPlugins: { listPlugins } as never,
    });

    await waitFor(() => expect(screen.getByText('@kb-labs/review')).toBeDefined());
    expect(listPlugins).toHaveBeenCalledWith('prj_1');
  });

  // case: S-011.7
  it('shows recorded verification and distinguishes unsigned and unavailable signatures', async () => {
    const listPlugins = vi.fn().mockResolvedValue([
      makePlugin({ id: '@kb-labs/signed', source: 'marketplace', signatureStatus: 'verified', enabled: false }),
      makePlugin({ id: '@kb-labs/unsigned', source: 'marketplace', signatureStatus: 'unsigned' }),
      makePlugin({ id: '@kb-labs/local' }),
    ]);
    renderPage({ projectPlugins: { listPlugins } as never });

    const signedRow = await screen.findByRole('row', { name: /@kb-labs\/signed/ });
    expect(within(signedRow).getByRole('cell', { name: 'Verified' })).toBeDefined();
    expect(within(signedRow).getByRole('switch', { name: 'Enable @kb-labs/signed' })).toBeDefined();
    expect(within(screen.getByRole('row', { name: /@kb-labs\/unsigned/ })).getByRole('cell', { name: 'Unsigned' })).toBeDefined();
    expect(within(screen.getByRole('row', { name: /@kb-labs\/local/ })).getByRole('cell', { name: 'Unavailable' })).toBeDefined();
  });

  it('toggles a plugin on via the switch', async () => {
    const listPlugins = vi.fn().mockResolvedValue([makePlugin({ enabled: false })]);
    const enablePlugin = vi.fn().mockResolvedValue({ id: '@kb-labs/commit', enabled: true });
    renderPage({
      projectPlugins: { listPlugins, enablePlugin } as never,
    });

    await waitFor(() => expect(screen.getByText('@kb-labs/commit')).toBeDefined());

    await act(async () => {
      fireEvent.click(screen.getByRole('switch'));
    });

    await waitFor(() => expect(enablePlugin).toHaveBeenCalledWith('prj_1', '@kb-labs/commit'));
  });

  // case: S-182.5
  it('shows the UX error message and hint when package installation fails', async () => {
    const listPlugins = vi.fn().mockResolvedValue([]);
    const installPlugin = vi.fn().mockRejectedValue(new KBError(
      'KB_PLUGIN_NOT_FOUND',
      'Package @kb-labs/unknown-package was not found.',
      404,
      undefined,
      'Run `kb marketplace search` to find a package in the registry.',
    ));
    renderPage({ projectPlugins: { listPlugins, installPlugin } as never });

    fireEvent.change(screen.getByLabelText('Plugin package and version'), {
      target: { value: '@kb-labs/unknown-package' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Package @kb-labs/unknown-package was not found.');
    expect(alert.textContent).toContain('Run `kb marketplace search`');
    expect(installPlugin).toHaveBeenCalledWith('prj_1', '@kb-labs/unknown-package');
    expect(screen.queryByText(/unknown-package.*1\.0\.0/)).toBeNull();
  });
});
