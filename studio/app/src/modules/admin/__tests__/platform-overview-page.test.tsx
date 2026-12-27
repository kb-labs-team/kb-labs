/**
 * @vitest-environment jsdom
 *
 * Component state tests for PlatformOverviewPage (/admin/platform/configuration).
 * These isolated loading / redacted / empty / error states previously relied on
 * page.route() mocks inside e2e/studio/scenarios/default/cases/navigation-scope.spec.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '../../../providers/data-sources-provider';
import { PlatformOverviewPage } from '../platform-overview-page';

function renderConfigTab(getConfig: () => Promise<unknown>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sources = { platform: { getConfig } } as unknown as DataSources;
  return render(
    <QueryClientProvider client={queryClient}>
      <DataSourcesContext.Provider value={sources}>
        <MemoryRouter initialEntries={['/admin/platform/configuration']}>
          <Routes>
            <Route path="/admin/platform/:tab" element={<PlatformOverviewPage />} />
          </Routes>
        </MemoryRouter>
      </DataSourcesContext.Provider>
    </QueryClientProvider>,
  );
}

describe('PlatformOverviewPage configuration states', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });

  // case: S-362.4
  it('shows loading status while platform config request is pending', () => {
    let release!: () => void;
    const pending = new Promise((resolve) => {
      release = () => resolve(null);
    });
    renderConfigTab(() => pending);

    expect(screen.getByRole('status').textContent).toContain('Loading platform configuration');
    release();
  });

  // case: S-362.4
  it('lists withheld parameters when config reports redacted fields', async () => {
    renderConfigTab(async () => ({
      schema: 'kb.platform.config/1',
      ts: new Date().toISOString(),
      adapters: {},
      adapterOptions: {},
      execution: { mode: 'local' },
      redacted: ['adapterOptions.token'],
    }));

    await waitFor(() => expect(screen.getByText(/Withheld parameters \(1\)/)).toBeDefined());
    expect(screen.getByText('adapterOptions.token')).toBeDefined();
    expect(screen.queryByRole('button', { name: /save|edit/i })).toBeNull();
  });

  // case: S-362.4
  it('renders empty state when backend returns null configuration', async () => {
    renderConfigTab(async () => null);

    await waitFor(() => expect(screen.getByText(/No platform configuration available/i)).toBeDefined());
  });

  // case: S-362.4
  it('renders error alert when platform config request fails after retries', async () => {
    const getConfig = vi.fn(async () => {
      throw new Error('500 Internal Server Error');
    });
    renderConfigTab(getConfig);

    // usePlatformConfig configures retry: 2 with retryDelay: 1_000ms.
    await waitFor(
      () => expect(screen.getByRole('alert').textContent).toContain('Failed to load platform configuration'),
      { timeout: 4_000 },
    );
    expect(getConfig).toHaveBeenCalledTimes(3);
  });
});
