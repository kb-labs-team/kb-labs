/** @vitest-environment jsdom */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { PluginsPage } from '../marketplace-page';

const entry = { id: '@kb-labs/commit', version: '1.0.0', description: 'Commits', primaryKind: 'plugin', provides: ['plugin'] };
function setup(installed = true, catalogEntry = entry) {
  const search = vi.fn().mockResolvedValue([catalogEntry]);
  const listAdapters = vi.fn().mockResolvedValue([{ id: '@kb-labs/adapters-fs', version: '1.0.0', enabled: true, scope: 'platform', boundSlots: ['storage'] }]);
  const listPlugins = vi.fn().mockResolvedValue(installed ? [{ ...entry, source: 'marketplace', enabled: true, scope: 'project' }] : []);
  const disablePlugin = vi.fn().mockResolvedValue({ id: entry.id, enabled: false });
  const installPlugin = vi.fn().mockResolvedValue({});
  const sources = { projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'prj_1', name: 'Project A', pathExists: true }]) }, marketplace: { search, listAdapters }, projectPlugins: { listPlugins, disablePlugin, installPlugin } } as unknown as DataSources;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><DataSourcesContext.Provider value={sources}><ProjectContextProvider><MemoryRouter><PluginsPage /></MemoryRouter></ProjectContextProvider></DataSourcesContext.Provider></QueryClientProvider>);
  return { search, listAdapters, listPlugins, disablePlugin, installPlugin };
}
describe('Unified Marketplace', () => {
  beforeEach(() => {
    localStorage.setItem('kb-studio-active-project', 'prj_1');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  });
  // case: S-182.1
  it('searches available packages instead of only installed manifests', async () => {
    const { search } = setup();
    fireEvent.change(screen.getByPlaceholderText('Search marketplace'), { target: { value: 'commit' } });
    await waitFor(() => expect(search).toHaveBeenCalledWith('commit'));
    expect(await screen.findByText('@kb-labs/commit')).toBeTruthy();
  });
  // case: S-182.2
  it('installs a discovered package into the selected project', async () => {
    const { installPlugin } = setup(false);
    const wait = { timeout: 10_000 };
    fireEvent.click(await screen.findByRole('button', { name: '@kb-labs/commit' }, wait));
    expect(await screen.findByText('Package signature is verified during installation from the Registry.', {}, wait)).toBeDefined();
    const installButton = await screen.findByRole<HTMLButtonElement>('button', { name: 'Install Commit' }, wait);
    await waitFor(() => expect(installButton.disabled).toBe(false), wait);
    fireEvent.click(installButton);
    await waitFor(() => expect(installPlugin).toHaveBeenCalledWith('prj_1', '@kb-labs/commit@1.0.0'), wait);
    expect((await screen.findByRole('status', {}, wait)).textContent).toContain('Installed Commit for Project A');
  });
  it('does not install a legacy catalog entry without a published identity', async () => {
    setup(false, { ...entry, installable: false } as typeof entry);
    fireEvent.click(await screen.findByRole('button', { name: '@kb-labs/commit' }));
    const installButton = await screen.findByRole('button', { name: 'Install Commit' });
    expect((installButton as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Registry did not publish an install identity for this package.')).toBeTruthy();
    expect(screen.queryByText(/signature is verified/)).toBeNull();
  });
  // case: S-011.7
  it('manages installed plugins in the selected project', async () => {
    const { listPlugins, disablePlugin } = setup();
    fireEvent.click(screen.getByRole('tab', { name: 'Installed' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Disable @kb-labs/commit' }));
    await waitFor(() => expect(disablePlugin).toHaveBeenCalledWith('prj_1', '@kb-labs/commit'));
    expect(listPlugins).toHaveBeenCalledWith('prj_1');
  });
  // case: S-182.6
  it('shows installed platform adapters and their bindings', async () => {
    setup();
    fireEvent.click(screen.getByRole('tab', { name: 'Adapters' }));
    expect(await screen.findByText('@kb-labs/adapters-fs')).toBeTruthy();
    expect(screen.getByText('storage')).toBeTruthy();
  });
});
