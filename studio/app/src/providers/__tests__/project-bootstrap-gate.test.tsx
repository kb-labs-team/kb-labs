/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '../data-sources-provider';
import { ProjectContextProvider } from '../project-context-provider';
import { ProjectBootstrapGate } from '../project-bootstrap-gate';

const query = vi.hoisted(() => ({
  result: {} as Record<string, unknown>,
  refetch: vi.fn(),
  scopedRequest: vi.fn(),
}));

vi.mock('@kb-labs/studio-data-client', () => {
  class MockKBError extends Error {
    hint: string | undefined = undefined;
  }
  return {
    KBError: MockKBError,
    useProjects: () => ({ ...query.result, refetch: query.refetch }),
    useCreateProject: () => ({ isPending: false, mutateAsync: vi.fn() }),
    useAddProject: () => ({ isPending: false, mutateAsync: vi.fn() }),
  };
});

const project = { id: 'project-one', name: 'project-one' } as ProjectEntry;
const sources = { projects: { pickFolder: vi.fn() } } as unknown as DataSources;

function ScopedRequestProbe() {
  useEffect(() => query.scopedRequest(), []);
  return <div data-testid="main-shell">Studio shell</div>;
}

function renderGate(initialEntry = '/dashboard?tab=overview#summary') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <DataSourcesContext.Provider value={sources}>
        <ProjectContextProvider>
          <ProjectBootstrapGate><ScopedRequestProbe /></ProjectBootstrapGate>
        </ProjectContextProvider>
      </DataSourcesContext.Provider>
    </MemoryRouter>,
  );
}

describe('ProjectBootstrapGate', () => {
  beforeEach(() => {
    window.localStorage.clear();
    query.refetch.mockReset();
    query.scopedRequest.mockReset();
    query.result = { data: undefined, isLoading: true, isSuccess: false, isError: false, isFetching: false };
  });

  it('keeps the main shell hidden while the registry is loading', () => {
    renderGate();

    expect(screen.getByTestId('project-registry-loading')).toBeTruthy();
    expect(screen.queryByTestId('main-shell')).toBeNull();
    expect(query.scopedRequest).not.toHaveBeenCalled();
  });

  it('shows a retry screen on registry errors and does not clear saved selection', () => {
    window.localStorage.setItem('kb-studio-active-project', 'saved-project');
    query.result = { data: undefined, isLoading: false, isSuccess: false, isError: true, isFetching: false };
    renderGate();

    expect(screen.getByRole('heading', { name: 'Projects unavailable' })).toBeTruthy();
    expect(screen.getByText('Studio could not load registered projects. Retry to try again.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(query.refetch).toHaveBeenCalledOnce();
    expect(window.localStorage.getItem('kb-studio-active-project')).toBe('saved-project');
    expect(screen.queryByTestId('main-shell')).toBeNull();
    expect(query.scopedRequest).not.toHaveBeenCalled();
  });

  it('shows retry for an empty cached result after a failed refetch and keeps the saved selection', () => {
    window.localStorage.setItem('kb-studio-active-project', 'saved-project');
    query.result = { data: [], isLoading: false, isSuccess: false, isError: true, isFetching: false };
    renderGate();

    expect(screen.getByRole('heading', { name: 'Projects unavailable' })).toBeTruthy();
    expect(screen.queryByTestId('project-onboarding')).toBeNull();
    expect(screen.queryByTestId('main-shell')).toBeNull();
    expect(window.localStorage.getItem('kb-studio-active-project')).toBe('saved-project');
    expect(query.scopedRequest).not.toHaveBeenCalled();
  });

  it('keeps the shell when a failed background refetch has a cached selected project', () => {
    window.localStorage.setItem('kb-studio-active-project', project.id);
    query.result = { data: [project], isLoading: false, isSuccess: false, isError: true, isFetching: false };
    renderGate();

    expect(screen.getByTestId('main-shell')).toBeTruthy();
    expect(query.scopedRequest).toHaveBeenCalledOnce();
    expect(screen.queryByRole('heading', { name: 'Projects unavailable' })).toBeNull();
  });

  it('shows onboarding for a successfully empty registry and clears stale selection', async () => {
    window.localStorage.setItem('kb-studio-active-project', 'stale-project');
    query.result = { data: [], isLoading: false, isSuccess: true, isError: false, isFetching: false };
    renderGate();

    expect(screen.getByTestId('project-onboarding')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Set up your first project' })).toBeTruthy();
    expect(screen.queryByTestId('main-shell')).toBeNull();
    expect(query.scopedRequest).not.toHaveBeenCalled();
    await waitFor(() => expect(window.localStorage.getItem('kb-studio-active-project')).toBeNull());
  });

  it('allows org-scoped /admin/* and user-scoped /settings/* routes to render when the user has zero accessible projects', async () => {
    query.result = { data: [], isLoading: false, isSuccess: true, isError: false, isFetching: false };
    const { unmount } = renderGate('/admin/audit');

    expect(screen.getByTestId('main-shell')).toBeTruthy();
    expect(screen.queryByTestId('project-onboarding')).toBeNull();
    expect(query.scopedRequest).toHaveBeenCalledOnce();

    unmount();
    renderGate('/settings/general');
    expect(screen.getByTestId('main-shell')).toBeTruthy();
    expect(screen.queryByTestId('project-onboarding')).toBeNull();
  });

  it('selects a valid project before mounting the main shell', async () => {
    query.result = { data: [project], isLoading: false, isSuccess: true, isError: false, isFetching: false };
    renderGate();

    await waitFor(() => expect(screen.getByTestId('main-shell')).toBeTruthy());
    expect(window.localStorage.getItem('kb-studio-active-project')).toBe(project.id);
    expect(query.scopedRequest).toHaveBeenCalledOnce();
  });
});
