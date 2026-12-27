/** @vitest-environment jsdom */
/**
 * Migrated from e2e/studio/fixture-cases/observability-console.spec.ts.
 * Covers @S-378.1, @S-378.5, and @S-378.6 against real cache-metrics helpers,
 * LogInspectorDrawer, and LogDetailPage without browser route mocking.
 * Note: Live Prometheus chart canvas rendering and URL-synced SSE gating on
 * PrometheusMetricsPage / LogsPage require a real browser/gateway stack.
 */
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  createDataSources,
  type DataSources,
  type LogRecord,
  type ObservabilityDataSource,
} from '@kb-labs/studio-data-client';
import { AuthContext, type AuthState } from '@/auth/auth-provider';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { LogInspectorDrawer } from '@/modules/observability/components/LogInspectorDrawer';
import { LogDetailPage } from '@/modules/observability/pages/log-detail-page';
import {
  formatCacheHitRate,
  formatCacheSize,
  getCacheEvictionsTone,
  getCacheHitRateTone,
} from '@/modules/observability/utils/cache-metrics';

const NOW = Date.now();

const ERROR_LOG: LogRecord = {
  id: 'log-err-1',
  time: new Date(NOW - 5_000).toISOString(),
  level: 'error',
  msg: 'Plugin route mount failed for agents',
  serviceId: 'rest',
  plugin: 'agents',
  operation: 'plugin.mount',
  reasonCode: 'route_mount_failed',
  traceId: 'trace-abc-123',
  requestId: 'req-001',
  err: {
    name: 'MountError',
    message: 'Duplicate route',
    stack: 'MountError: Duplicate route\n    at mountPlugin (rest.ts:42)',
  },
};

const RELATED_LOG: LogRecord = {
  id: 'log-info-2',
  time: new Date(NOW - 4_000).toISOString(),
  level: 'info',
  msg: 'Retrying route mount',
  serviceId: 'rest',
  plugin: 'agents',
  operation: 'plugin.mount',
  traceId: 'trace-abc-123',
  requestId: 'req-001',
};

function makeAuth(): AuthState {
  return {
    status: 'authenticated',
    user: {
      userId: 'local-admin',
      email: 'local-admin',
      tenantId: 'local',
      namespaceId: 'local',
    },
    permissions: new Set([
      'projects:read',
      'plugins:read',
      'platform-settings:read',
    ]),
    login: vi.fn<AuthState['login']>().mockResolvedValue(undefined),
    logout: vi.fn<AuthState['logout']>().mockResolvedValue(undefined),
  };
}

function makeDataSources(getLogImpl: ObservabilityDataSource['getLog']): DataSources {
  const base = createDataSources({ mode: 'mock' });
  return {
    ...base,
    observability: {
      ...base.observability,
      getLog: getLogImpl,
    },
  };
}

afterEach(() => {
  cleanup();
});

describe('observability-console (migrated from fixture-cases/observability-console.spec.ts)', () => {
  // case: S-378.1
  it('formats cache hit rate, byte size, and threshold tones consistently', () => {
    expect(formatCacheHitRate(0.72)).toBe('72.0%');
    expect(getCacheHitRateTone(0.72)).toBe('success');
    expect(formatCacheSize(374_771)).toBe('366.0 KB');
    expect(getCacheEvictionsTone(3)).toBe('warning');
  });

  // case: S-378.5
  it('renders LogInspectorDrawer correlation fields, loads Related tab with Current badge, filters traceId, and opens full page', async () => {
    const onApplyFilter = vi.fn();
    const onSelectLog = vi.fn();
    const onClose = vi.fn();
    const getLog = vi.fn<ObservabilityDataSource['getLog']>().mockResolvedValue({
      log: ERROR_LOG,
      related: [RELATED_LOG],
    });
    const source = makeDataSources(getLog).observability;

    render(
      <MemoryRouter initialEntries={['/observability/logs']}>
        <AuthContext.Provider value={makeAuth()}>
          <Routes>
            <Route
              path="/observability/logs"
              element={
                <LogInspectorDrawer
                  log={ERROR_LOG}
                  open
                  source={source}
                  onClose={onClose}
                  onSelectLog={onSelectLog}
                  onApplyFilter={onApplyFilter}
                />
              }
            />
            <Route
              path="/observability/logs/:id"
              element={<div data-testid="full-log-route">Full log page</div>}
            />
          </Routes>
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    const drawer = screen.getByRole('dialog');
    expect(within(drawer).getAllByText(/route_mount_failed/).length).toBeGreaterThan(0);
    expect(within(drawer).getAllByText('trace-abc-123').length).toBeGreaterThan(0);

    // Filter traceId triggers callback
    fireEvent.click(within(drawer).getByRole('button', { name: /Filter traceId/i }));
    expect(onApplyFilter).toHaveBeenCalledWith('traceId', 'trace-abc-123');

    // Related tab fetches correlated logs and marks current anchor
    fireEvent.click(within(drawer).getByRole('tab', { name: /Related/i }));
    await waitFor(() => expect(getLog).toHaveBeenCalledWith('log-err-1', true));
    expect(await within(drawer).findByText('Retrying route mount')).toBeTruthy();
    expect(within(drawer).getByText('Current')).toBeTruthy();

    // Open full page navigates to /observability/logs/log-err-1
    fireEvent.click(within(drawer).getByRole('button', { name: /Open full page/i }));
    expect(await screen.findByTestId('full-log-route')).toBeTruthy();
  });

  // case: S-378.6
  it('renders LogDetailPage with MountError, related log entry, and no unknown placeholder', async () => {
    const getLog = vi.fn<ObservabilityDataSource['getLog']>().mockResolvedValue({
      log: ERROR_LOG,
      related: [RELATED_LOG],
    });
    const sources = makeDataSources(getLog);

    render(
      <MemoryRouter initialEntries={['/observability/logs/log-err-1']}>
        <AuthContext.Provider value={makeAuth()}>
          <DataSourcesContext.Provider value={sources}>
            <Routes>
              <Route path="/observability/logs/:id" element={<LogDetailPage />} />
            </Routes>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('MountError')).toBeTruthy();
    expect(screen.getByText('Retrying route mount')).toBeTruthy();
    expect(screen.queryByText('unknown')).toBeNull();
  });
});
