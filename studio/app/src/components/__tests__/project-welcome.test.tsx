/** @vitest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { ProjectGate } from '../project-welcome';
import type { DataSources } from '@kb-labs/studio-data-client';

const project = { id: 'prj_example', name: 'Example', path: '/tmp/example', pathExists: true };

function renderGate(listProjects: () => Promise<unknown>, addProject = vi.fn(), pickDirectory = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><ProjectContextProvider>
    <DataSourcesContext.Provider value={{ projects: { listProjects, addProject, pickDirectory } } as unknown as DataSources}>
      <ProjectGate><div>Workspace content</div></ProjectGate>
    </DataSourcesContext.Provider>
  </ProjectContextProvider></QueryClientProvider>);
}

describe('ProjectGate', () => {
  beforeEach(() => window.localStorage.clear());

  // case: S-120.1
  it('welcomes a new user and enters the workspace after registration', async () => {
    const addProject = vi.fn().mockResolvedValue(project);
    renderGate(vi.fn().mockResolvedValueOnce([]).mockResolvedValue([project]), addProject);
    expect(await screen.findByTestId('project-welcome')).toBeTruthy();
    expect(screen.queryByText('Workspace content')).toBeNull();
    fireEvent.change(await screen.findByTestId('project-path'), { target: { value: project.path } });
    fireEvent.click(screen.getByTestId('project-add'));
    await waitFor(() => expect(addProject).toHaveBeenCalledWith({ path: project.path, name: undefined }));
    expect(await screen.findByText('Workspace content')).toBeTruthy();
    expect(window.localStorage.getItem('kb-studio-active-project')).toBe(project.id);
  });

  // case: S-120.3
  it('requires an explicit selection when a saved project no longer exists', async () => {
    window.localStorage.setItem('kb-studio-active-project', 'prj_stale');
    renderGate(vi.fn().mockResolvedValue([project]));
    fireEvent.click(await screen.findByTestId('project-choice-prj_example'));
    expect(await screen.findByText('Workspace content')).toBeTruthy();
  });

  it('shows a retryable error instead of treating a failed list as empty', async () => {
    renderGate(vi.fn().mockRejectedValue(new Error('Network unavailable')));
    expect(await screen.findByText(/could not load projects/i)).toBeTruthy();
    expect(screen.queryByTestId('project-add')).toBeNull();
  });

  it('fills the folder path from Browse and keeps it when the picker is cancelled', async () => {
    const pickDirectory = vi.fn().mockResolvedValueOnce('/workspace/picked').mockResolvedValueOnce(null);
    renderGate(vi.fn().mockResolvedValue([]), vi.fn(), pickDirectory);
    const browse = await screen.findByTestId('project-browse');
    fireEvent.click(browse);
    await waitFor(() => expect(pickDirectory).toHaveBeenCalledTimes(1));
    expect((screen.getByTestId('project-path') as HTMLInputElement).value).toBe('/workspace/picked');
    fireEvent.click(browse);
    await waitFor(() => expect(pickDirectory).toHaveBeenCalledTimes(2));
    expect((screen.getByTestId('project-path') as HTMLInputElement).value).toBe('/workspace/picked');
  });

  it('shows a readable error when the directory picker is unavailable', async () => {
    renderGate(vi.fn().mockResolvedValue([]), vi.fn(), vi.fn().mockRejectedValue(new Error('Picker unavailable')));
    fireEvent.click(await screen.findByTestId('project-browse'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/folder picker is unavailable/i);
  });
});
