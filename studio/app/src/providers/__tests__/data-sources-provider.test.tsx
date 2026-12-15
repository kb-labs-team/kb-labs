/** @vitest-environment jsdom */
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/config/studio.config', () => ({ studioConfig: { dataSourceMode: 'rest', apiBaseUrl: '', gatewayToken: '' } }));
vi.mock('@kb-labs/studio-data-client', () => ({ createDataSources: vi.fn(() => ({})) }));

import { DataSourcesProvider } from '../data-sources-provider';
import { ProjectContextProvider, useProjectContext } from '../project-context-provider';

afterEach(() => { cleanup(); window.localStorage.clear(); });

describe('DataSourcesProvider project switching', () => {
  it('marks analytics and adapter results stale before loading the newly selected project', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['analytics', 'stats'], { marker: 'project-a' });
    client.setQueryData(['adapters', 'llm', 'usage', undefined, undefined], { marker: 'project-a' });
    client.setQueryData(['projects'], [{ id: 'project-a' }]);

    function Switcher() {
      const { setProjectId } = useProjectContext();
      return <button onClick={() => setProjectId('project-b')}>Switch project</button>;
    }
    render(
      <QueryClientProvider client={client}>
        <ProjectContextProvider>
          <DataSourcesProvider><Switcher /></DataSourcesProvider>
        </ProjectContextProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText('Switch project'));

    await waitFor(() => {
      expect(client.getQueryState(['analytics', 'stats'])?.isInvalidated).toBe(true);
      expect(client.getQueryState(['adapters', 'llm', 'usage', undefined, undefined])?.isInvalidated).toBe(true);
    });
    expect(client.getQueryData(['projects'])).toEqual([{ id: 'project-a' }]);
  });
});
