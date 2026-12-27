/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectBootstrapGate } from '../project-bootstrap-gate';
import { ProjectContextProvider } from '../project-context-provider';

const projects = vi.hoisted(() => ({
  listProjects: vi.fn(), pickFolder: vi.fn(), createProject: vi.fn(), addProject: vi.fn(),
}));
vi.mock('../data-sources-provider', () => ({ useDataSources: () => ({ projects }) }));

const deepLink = '/p/workflows/definitions?tab=recent#run-42';
function Destination() {
  const { pathname, search, hash } = useLocation();
  return <output>{pathname}{search}{hash}</output>;
}

function openGate() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[deepLink]}>
        <Destination />
        <ProjectContextProvider>
          <ProjectBootstrapGate><main>Studio shell</main></ProjectBootstrapGate>
        </ProjectContextProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
});

// case: S-336.2
// case: S-120.10
it('retains the selection through a failed registry request and clears it only after an empty retry', async () => {
  const key = 'kb-studio-active-project';
  localStorage.setItem(key, 'stale');
  let rejectRequest!: (error: Error) => void;
  projects.listProjects.mockReturnValueOnce(new Promise((_, reject) => { rejectRequest = reject; }))
    .mockResolvedValueOnce([]);
  openGate();
  expect(screen.getByTestId('project-registry-loading')).toBeDefined();
  expect(screen.queryByText('Studio shell')).toBeNull();
  expect(screen.queryByTestId('project-onboarding')).toBeNull();
  rejectRequest(new Error('Registry unavailable'));
  expect(await screen.findByText('Projects unavailable')).toBeDefined();
  expect(screen.getByText('Studio could not load registered projects. Retry to try again.')).toBeDefined();
  expect(screen.queryByTestId('project-onboarding')).toBeNull();
  expect(screen.queryByText('Studio shell')).toBeNull();
  expect(localStorage.getItem(key)).toBe('stale');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByTestId('project-onboarding')).toBeDefined();
  await waitFor(() => expect(localStorage.getItem(key)).toBeNull());
  expect(screen.getByText(deepLink)).toBeDefined();
});

// case: S-336.3
// case: S-336.4
// case: S-336.5
// case: S-336.8
it('preserves Unicode picker results on cancel and failure and keeps the connect path separate', async () => {
  const parent = '/workspace/parent with spaces ü';
  const existing = parent + '/проект';
  projects.listProjects.mockResolvedValue([]);
  projects.pickFolder.mockResolvedValueOnce(parent).mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(existing);
  openGate();
  const choose = await screen.findByRole('button', { name: 'Choose parent folder' });
  const input = screen.getByLabelText('Parent folder') as HTMLInputElement;
  await act(async () => { fireEvent.click(choose); });
  expect(input.value).toBe(parent);
  await act(async () => { fireEvent.click(choose); });
  expect(input.value).toBe(parent);
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { fireEvent.click(choose); });
  expect(screen.getByRole('alert').textContent).toBe('Folder picker unavailable on this Host. Enter an absolute path visible to Host.');
  expect(input.value).toBe(parent);
  expect(input.disabled || input.readOnly).toBe(false);
  fireEvent.change(input, { target: { value: '/manual' } });
  expect(input.value).toBe('/manual');
  fireEvent.click(screen.getByText('Connect existing'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose project folder' })); });
  expect(screen.getByDisplayValue(existing)).toBe(screen.getByLabelText('Project folder'));
  expect(projects.createProject).not.toHaveBeenCalled();
  expect(projects.addProject).not.toHaveBeenCalled();
});
