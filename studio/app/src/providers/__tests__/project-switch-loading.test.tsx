/** @vitest-environment jsdom */
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';

vi.mock('@/config/studio.config', () => ({ studioConfig: { dataSourceMode: 'rest', apiBaseUrl: '', gatewayToken: '' } }));
vi.mock('@kb-labs/studio-data-client', () => ({ createDataSources: vi.fn(() => ({})) }));

import { DataSourcesProvider } from '../data-sources-provider';
import { ProjectContextProvider, useProjectContext } from '../project-context-provider';
import { ProjectSwitchLoading } from '../project-switch-loading';

type Result = { resolve: (value: string) => void; reject: (error: Error) => void };
const pending = new Map<string, Result[]>();
function deferredRequest(projectId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const requests = pending.get(projectId) ?? [];
    requests.push({ resolve, reject });
    pending.set(projectId, requests);
  });
}

afterEach(() => {
  cleanup();
  pending.clear();
  window.localStorage.clear();
});

function AnalyticsView() {
  const { projectId, setProjectId } = useProjectContext();
  const query = useQuery({
    queryKey: ['analytics', projectId, 'stats'],
    enabled: Boolean(projectId),
    staleTime: Infinity,
    retry: false,
    queryFn: () => deferredRequest(projectId!),
  });
  return (
    <>
      <button onClick={() => setProjectId('project-a')}>Select A</button>
      <button onClick={() => setProjectId('project-b')}>Select B</button>
      {query.isError ? <div>Analytics failed</div> : <div>{query.data ?? 'Waiting for analytics'}</div>}
    </>
  );
}

function setup() {
  window.localStorage.setItem('kb-studio-active-project', 'project-a');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProjectContextProvider>
        <DataSourcesProvider>
          <ProjectSwitchLoading><AnalyticsView /></ProjectSwitchLoading>
        </DataSourcesProvider>
      </ProjectContextProvider>
    </QueryClientProvider>,
  );
  return client;
}

async function resolveRequest(projectId: string, index: number, value: string) {
  await waitFor(() => expect(pending.get(projectId)?.length).toBeGreaterThan(index));
  pending.get(projectId)![index]!.resolve(value);
}

describe('ProjectSwitchLoading', () => {
  // case: S-182.9
  it('reveals a cached project when the new page has no request to start', async () => {
    window.localStorage.setItem('kb-studio-active-project', 'project-a');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['analytics', 'project-a', 'stats'], 'Project A cached');
    client.setQueryData(['analytics', 'project-b', 'stats'], 'Project B cached');
    render(
      <QueryClientProvider client={client}>
        <ProjectContextProvider>
          <ProjectSwitchLoading><AnalyticsView /></ProjectSwitchLoading>
        </ProjectContextProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Project A cached')).toBeTruthy();
    fireEvent.click(screen.getByText('Select B'));
    expect(await screen.findByText('Project B cached')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading project data' })).toBeNull());
    expect(pending.size).toBe(0);
  });

  // case: S-196.6
  it('hides prior project data, refetches A after B, ignores background loading, and releases on errors', async () => {
    const client = setup();
    await resolveRequest('project-a', 0, 'Project A first result');
    expect(await screen.findByText('Project A first result')).toBeTruthy();

    fireEvent.click(screen.getByText('Select B'));
    await waitFor(() => expect(pending.get('project-b')?.length).toBe(1));
    expect(screen.queryByText('Project A first result')).toBeNull();
    expect(screen.getByRole('status', { name: 'Loading project data' })).toBeTruthy();
    fireEvent.click(screen.getByText('Select A'));
    await waitFor(() => expect(pending.get('project-a')?.length).toBe(2));
    expect(screen.queryByText('Project B late result')).toBeNull();
    expect(screen.getByRole('status', { name: 'Loading project data' })).toBeTruthy();
    pending.get('project-b')![0]!.resolve('Project B late result');
    await waitFor(() => expect(screen.queryByText('Project B late result')).toBeNull());
    pending.get('project-a')![1]!.resolve('Project A fresh result');
    expect(await screen.findByText('Project A fresh result')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading project data' })).toBeNull());
    expect(screen.getByText('Project A fresh result')).toBeTruthy();

    void client.invalidateQueries({ queryKey: ['analytics', 'project-a'] });
    await waitFor(() => expect(pending.get('project-a')?.length).toBe(3));
    expect(screen.queryByRole('status', { name: 'Loading project data' })).toBeNull();
    pending.get('project-a')![2]!.resolve('Project A background refresh');
    expect(await screen.findByText('Project A background refresh')).toBeTruthy();

    fireEvent.click(screen.getByText('Select B'));
    await waitFor(() => expect(pending.get('project-b')?.length).toBe(2));
    expect(screen.queryByText('Project A background refresh')).toBeNull();
    expect(screen.getByRole('status', { name: 'Loading project data' })).toBeTruthy();
    pending.get('project-b')![1]!.reject(new Error('Project B unavailable'));
    expect(await screen.findByText('Analytics failed')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading project data' })).toBeNull());
  });
});
