/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { ProjectContextSelector } from '../project-context-selector';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('ProjectContextSelector collapsed dropdown', () => {
  // case: S-362.6
  it('renders full project names in a menu beside the collapsed sidebar without a covering tooltip', async () => {
    const projectName = 'kestrel-labs-workspace';
    const sources = { projects: { listProjects: vi.fn().mockResolvedValue([
      { id: 'project-a', name: projectName },
      { id: 'project-b', name: 'another-project-with-a-long-name' },
    ]) } };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DataSourcesContext.Provider value={sources as never}>
          <ProjectContextProvider>
            <ProjectContextSelector collapsed />
          </ProjectContextProvider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    await userEvent.setup().click(await screen.findByRole('button', { name: /Active project/ }));
    const projectItem = await screen.findByRole('menuitem', { name: projectName });
    expect(projectItem.textContent).toBe(projectName);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(projectItem.closest('.ant-dropdown-menu-inline-collapsed-noicon')).toBeNull();
    await userEvent.setup().click(screen.getByRole('menuitem', { name: 'another-project-with-a-long-name' }));
    expect(await screen.findByRole('button', { name: /Active project: another-project-with-a-long-name/ })).toBeTruthy();
  });
});
