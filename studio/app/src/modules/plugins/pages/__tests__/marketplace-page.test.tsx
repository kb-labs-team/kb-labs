/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { PluginsPage } from '../marketplace-page';

describe('Marketplace', () => {
  beforeEach(() => {
    localStorage.setItem('kb-studio-active-project', 'prj_1');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  });

  // case: S-182.8
  it('shows an unavailable state on catalog failure and retries', async () => {
    const search = vi.fn().mockRejectedValueOnce(new Error('registry unavailable')).mockResolvedValueOnce([]);
    const sources = { projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'prj_1', name: 'Project A', pathExists: true }]) }, marketplace: { search }, projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) } } as unknown as DataSources;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={queryClient}><DataSourcesContext.Provider value={sources}><ProjectContextProvider><MemoryRouter><PluginsPage /></MemoryRouter></ProjectContextProvider></DataSourcesContext.Provider></QueryClientProvider>);
    expect(await screen.findByText('Marketplace unavailable')).toBeTruthy();
    expect(screen.getByText('Check the Marketplace Registry address and connection, then retry.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No packages found')).toBeTruthy();
    expect(search).toHaveBeenCalledTimes(2);
  });
});
