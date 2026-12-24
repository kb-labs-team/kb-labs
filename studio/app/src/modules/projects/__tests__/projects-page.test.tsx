/**
 * @vitest-environment jsdom
 *
 * ProjectsPage (stage 6, first slice): lists registered projects, adds one
 * through the modal, and removes one — all through the injected
 * ProjectsDataSource, never touching files directly.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import type { DataSources } from '@kb-labs/studio-data-client';
import { KBError } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '../../../providers/data-sources-provider';
import { ProjectContextProvider } from '../../../providers/project-context-provider';
import { ProjectContextSelector } from '../../../components/project-context-selector';
import { ProjectsPage } from '../pages/projects-page';

function makeEntry(overrides: Partial<ProjectEntry>): ProjectEntry {
  return {
    id: 'prj_1',
    name: 'demo',
    status: 'active',
    declaration: 'present',
    pathExists: true,
    addedAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: null,
    path: '/workspace/demo',
    stateDir: '/home/user/.kb/state/prj_1',
    runtime: { state: 'stopped', restarts: 0, keptRunningSchedules: 0 },
    ...overrides,
  };
}

function renderPage(sources: Partial<DataSources>, showProjectSelector = false) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DataSourcesContext.Provider value={sources as DataSources}>
        <ProjectContextProvider>
          <ProjectsPage />
          {showProjectSelector && <ProjectContextSelector />}
        </ProjectContextProvider>
      </DataSourcesContext.Provider>
    </QueryClientProvider>,
  );
}

describe('ProjectsPage', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });

  it('shows an empty state when no project is registered', async () => {
    const listProjects = vi.fn().mockResolvedValue([]);
    renderPage({ projects: { listProjects } as never });

    await waitFor(() => expect(screen.getByText(/no projects registered/i)).toBeDefined());
  });

  it('lists registered projects with their runtime status', async () => {
    const listProjects = vi.fn().mockResolvedValue([
      makeEntry({ name: 'kb-labs-workspace', runtime: { state: 'ready', restarts: 0, keptRunningSchedules: 0 } }),
    ]);
    renderPage({ projects: { listProjects } as never });

    await waitFor(() => expect(screen.getByText('kb-labs-workspace')).toBeDefined());
    expect(screen.getByText('Running')).toBeDefined();
  });

  // case: S-196.5
  it('restores a registered active project and replaces stale IDs with the first registered project', async () => {
    const projectA = makeEntry({ id: 'prj_a', name: 'Project A' });
    const projectB = makeEntry({ id: 'prj_b', name: 'Project B' });
    const listProjects = vi.fn().mockResolvedValue([projectA, projectB]);
    const sources = { projects: { listProjects } as never };

    window.localStorage.setItem('kb-studio-active-project', projectB.id);
    const savedSelection = renderPage(sources, true);
    await waitFor(() => expect(screen.getByRole('button', { name: /Active project/ }).textContent).toContain(projectB.name));
    expect(window.localStorage.getItem('kb-studio-active-project')).toBe(projectB.id);
    savedSelection.unmount();

    window.localStorage.setItem('kb-studio-active-project', 'stale-project-id');
    renderPage(sources, true);
    await waitFor(() => expect(screen.getByRole('button', { name: /Active project/ }).textContent).toContain(projectA.name));
    expect(window.localStorage.getItem('kb-studio-active-project')).toBe(projectA.id);
  });

  it('shows the schedule lease keeping a project runtime warm', async () => {
    const listProjects = vi.fn().mockResolvedValue([
      makeEntry({ runtime: { state: 'ready', restarts: 0, keptRunningSchedules: 2 } }),
    ]);
    renderPage({ projects: { listProjects } as never });

    await waitFor(() => expect(screen.getByText('2 schedules keep it running')).toBeDefined());
  });

  it('renders a human-readable label for reloading runtimes', async () => {
    const listProjects = vi.fn().mockResolvedValue([
      makeEntry({ runtime: { state: 'reloading', restarts: 0, keptRunningSchedules: 0 } }),
    ]);
    renderPage({ projects: { listProjects } as never });

    await waitFor(() => expect(screen.getByText('Reloading')).toBeDefined());
  });

  it('opens a project detail drawer when clicking a row and links to schedules', async () => {
    const listProjects = vi.fn().mockResolvedValue([
      makeEntry({
        id: 'prj_detail',
        name: 'workspace-alpha',
        path: '/work/workspace-alpha',
        declaration: 'present',
        runtime: { state: 'ready', restarts: 0, keptRunningSchedules: 2 },
      }),
    ]);
    renderPage({ projects: { listProjects } as never });

    await waitFor(() => expect(screen.getByText('workspace-alpha')).toBeDefined());
    fireEvent.click(screen.getByText('workspace-alpha'));

    const drawer = await screen.findByTestId('project-detail-drawer');
    expect(drawer.textContent).toContain('/work/workspace-alpha');
    expect(drawer.textContent).toContain('present');
    expect(drawer.textContent).toContain('2 schedules keep it running');
    const schedulesLink = screen.getByRole('link', { name: 'View schedules' });
    expect(schedulesLink.getAttribute('href')).toBe('/p/workflows/crons');
  });

  it('removes a project via the actions menu and confirmation modal', async () => {
    const listProjects = vi.fn().mockResolvedValue([makeEntry({})]);
    const removeProject = vi.fn().mockResolvedValue({ id: 'prj_1' });
    renderPage({ projects: { listProjects, removeProject } as never });

    await waitFor(() => expect(screen.getByText('demo')).toBeDefined());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /actions for demo/i }));
    });
    await waitFor(() => expect(screen.getByText('Remove')).toBeDefined());

    await act(async () => {
      fireEvent.click(screen.getByText('Remove'));
    });
    await waitFor(() => expect(screen.getByText(/removes the project from studio/i)).toBeDefined());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /unregister/i }));
    });

    await waitFor(() => expect(removeProject).toHaveBeenCalledWith('prj_1'));
  });

  it('connects an existing folder through the registration API', async () => {
    const listProjects = vi.fn().mockResolvedValue([]);
    const addProject = vi.fn().mockResolvedValue(makeEntry({}));
    renderPage({ projects: { listProjects, addProject } as never });

    await waitFor(() => expect(screen.getByText(/no projects registered/i)).toBeDefined());

    fireEvent.click(screen.getAllByRole('button', { name: /add project/i })[0]!);
    fireEvent.click(screen.getByText('Connect existing', { exact: true }));
    await waitFor(() => expect(screen.getByLabelText(/project folder/i)).toBeDefined());

    fireEvent.change(screen.getByLabelText(/project folder/i), { target: { value: '/workspace/demo' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^connect project$/i }));
    });

    await waitFor(() =>
      expect(addProject).toHaveBeenCalledWith({ path: '/workspace/demo', name: undefined }),
    );
  });

  it('creates a project folder through Host and makes the project active', async () => {
    const listProjects = vi.fn().mockResolvedValue([]);
    const created = makeEntry({ name: 'new-app', path: '/workspace/new project' });
    const createProject = vi.fn().mockResolvedValue(created);
    renderPage({ projects: { listProjects, createProject } as never });

    await waitFor(() => expect(screen.getByText(/no projects registered/i)).toBeDefined());
    fireEvent.click(screen.getAllByRole('button', { name: /add project/i })[0]!);
    fireEvent.change(screen.getByLabelText(/project name/i), { target: { value: 'not a valid alias' } });
    fireEvent.change(screen.getByLabelText(/parent folder/i), { target: { value: '/workspace' } });
    fireEvent.change(screen.getByLabelText(/new folder name/i), { target: { value: 'new project' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^create project$/i }));
    });

    expect(screen.getByRole('alert').textContent).toContain('Project name must start with a letter or number');
    expect(createProject).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/project name/i), { target: { value: 'new-app' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^create project$/i }));
    });

    await waitFor(() => expect(createProject).toHaveBeenCalledWith({
      parentPath: '/workspace',
      folderName: 'new project',
      name: 'new-app',
    }));
    await waitFor(() => expect(window.localStorage.getItem('kb-studio-active-project')).toBe(created.id));
  });

  it('keeps connecting an existing folder on the registration API', async () => {
    const listProjects = vi.fn().mockResolvedValue([]);
    const connected = makeEntry({ name: 'existing-app', path: '/workspace/existing-app' });
    const addProject = vi.fn().mockResolvedValue(connected);
    renderPage({ projects: { listProjects, addProject } as never });

    await waitFor(() => expect(screen.getByText(/no projects registered/i)).toBeDefined());
    fireEvent.click(screen.getAllByRole('button', { name: /add project/i })[0]!);
    fireEvent.click(screen.getByText('Connect existing', { exact: true }));
    fireEvent.change(screen.getByLabelText(/project name/i), { target: { value: 'existing-app' } });
    fireEvent.change(screen.getByLabelText(/project folder/i), { target: { value: '/workspace/existing-app' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^connect project$/i }));
    });

    await waitFor(() => expect(addProject).toHaveBeenCalledWith({
      path: '/workspace/existing-app',
      name: 'existing-app',
    }));
    await waitFor(() => expect(window.localStorage.getItem('kb-studio-active-project')).toBe(connected.id));
  });

  it('shows Host creation errors inline and clears them when the form changes', async () => {
    const listProjects = vi.fn().mockResolvedValue([]);
    const createProject = vi.fn().mockRejectedValue(new KBError(
      'KB_RUNTIME_INPUT_INVALID',
      'The project destination already exists.',
      400,
      undefined,
      'Choose a new folder name or connect the existing folder instead.',
    ));
    renderPage({ projects: { listProjects, createProject } as never });

    await waitFor(() => expect(screen.getByText(/no projects registered/i)).toBeDefined());
    fireEvent.click(screen.getAllByRole('button', { name: /add project/i })[0]!);
    fireEvent.change(screen.getByLabelText(/parent folder/i), { target: { value: '/workspace' } });
    fireEvent.change(screen.getByLabelText(/new folder name/i), { target: { value: 'taken' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^create project$/i }));
    });

    expect((await screen.findByRole('alert')).textContent).toContain('The project destination already exists.');
    expect(screen.getByRole('alert').textContent).toContain('Choose a new folder name or connect the existing folder instead.');
    fireEvent.change(screen.getByLabelText(/new folder name/i), { target: { value: 'available' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('uses the Host folder picker, preserves values on cancel, and leaves manual fallback available', async () => {
    const listProjects = vi.fn().mockResolvedValue([]);
    const pickFolder = vi.fn()
      .mockResolvedValueOnce('/workspace/selected-parent')
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('Host picker unavailable'))
      .mockResolvedValueOnce('/workspace/existing-project');
    renderPage({ projects: { listProjects, pickFolder } as never });

    await waitFor(() => expect(screen.getByText(/no projects registered/i)).toBeDefined());
    fireEvent.click(screen.getAllByRole('button', { name: /add project/i })[0]!);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Choose parent folder' })));
    expect((screen.getByLabelText(/parent folder/i) as HTMLInputElement).value).toBe('/workspace/selected-parent');

    fireEvent.change(screen.getByLabelText(/parent folder/i), { target: { value: '/workspace/manual-parent' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Choose parent folder' })));
    expect((screen.getByLabelText(/parent folder/i) as HTMLInputElement).value).toBe('/workspace/manual-parent');
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Choose parent folder' })));
    expect(screen.getByRole('alert').textContent).toBe('Folder picker unavailable on this Host. Enter an absolute path visible to Host.');
    expect((screen.getByLabelText(/parent folder/i) as HTMLInputElement).value).toBe('/workspace/manual-parent');
    expect(screen.getByLabelText(/parent folder/i).hasAttribute('disabled')).toBe(false);

    fireEvent.click(screen.getByText('Connect existing', { exact: true }));
    expect((screen.getByRole('radio', { name: 'Connect existing' }) as HTMLInputElement).checked).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Choose project folder' })));
    expect((screen.getByLabelText(/project folder/i) as HTMLInputElement).value).toBe('/workspace/existing-project');
    expect(pickFolder).toHaveBeenCalledTimes(4);
  });

  it('keeps the newly connected project active when replacing a stale project list', async () => {
    const created = makeEntry({ id: 'prj_created', name: 'created-project', path: '/workspace/created' });
    const connected = makeEntry({ id: 'prj_connected', name: 'connected-project', path: '/workspace/connected' });
    let registeredProjects: ProjectEntry[] = [];
    const listProjects = vi.fn().mockImplementation(async () => [...registeredProjects]);
    const createProject = vi.fn().mockImplementation(async () => {
      registeredProjects = [...registeredProjects, created];
      return created;
    });
    const addProject = vi.fn().mockImplementation(async () => {
      registeredProjects = [...registeredProjects, connected];
      return connected;
    });
    renderPage({ projects: { listProjects, createProject, addProject } as never }, true);

    await waitFor(() => expect(screen.getByText(/no projects registered/i)).toBeDefined());
    fireEvent.click(screen.getAllByRole('button', { name: /add project/i })[0]!);
    fireEvent.change(screen.getByLabelText(/parent folder/i), { target: { value: '/workspace' } });
    fireEvent.change(screen.getByLabelText(/new folder name/i), { target: { value: 'created' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^create project$/i })));
    await waitFor(() => expect(screen.getByRole('button', { name: /Active project/ }).textContent).toContain('created-project'));

    fireEvent.click(screen.getAllByRole('button', { name: /add project/i })[0]!);
    fireEvent.click(screen.getByText('Connect existing', { exact: true }));
    fireEvent.change(screen.getByLabelText(/project folder/i), { target: { value: '/workspace/connected' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^connect project$/i })));

    await waitFor(() => expect(screen.getByRole('button', { name: /Active project/ }).textContent).toContain('connected-project'));
    expect(window.localStorage.getItem('kb-studio-active-project')).toBe(connected.id);
  });
});
