/** @vitest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { HealthBanner } from '@/components/health-banner';
import { KBNotificationBell } from '@/components/ui/kb-notification-bell';
import { SystemResourcesWidget } from '@/modules/dashboard/components/SystemResourcesWidget';
import { ActivityTimelineWidget } from '@/modules/dashboard/components/ActivityTimelineWidget';
import { PluginHealthWidget } from '@/modules/dashboard/components/PluginHealthWidget';

const queries = vi.hoisted(() => ({
  health: vi.fn(), ready: vi.fn(), history: vi.fn(),
}));
vi.mock('@/providers/data-sources-provider', () => ({ useDataSources: () => ({}) }));
vi.mock('@/i18n/use-manifest-i18n', () => ({ useManifestI18nBundle: () => ({}) }));
vi.mock('@kb-labs/studio-data-client', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/studio-data-client')>(),
  useHealthStatus: queries.health,
  useReadyStatus: queries.ready,
  useMetricsHistory: queries.history,
  usePluginsRegistry: () => ({ data: { manifests: [] } }),
}));
vi.mock('@kb-labs/studio-ui-kit', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/studio-ui-kit')>(),
  UIAreaChart: ({ data }: { data: unknown[] }) => <output aria-label="Area chart data">{JSON.stringify(data)}</output>,
}));

// case: S-120.5
it('expands only failing checks and prioritizes a readiness failure over degradation', () => {
  const refetch = vi.fn();
  queries.health.mockReturnValue({ refetch, data: { snapshot: {
    status: 'degraded', checks: [
      { id: 'database', status: 'ok' },
      { id: 'store', status: 'error', message: 'storage unavailable' },
    ],
  } } });
  queries.ready.mockReturnValue({ data: { ready: true } });
  const view = render(<HealthBanner />);
  expect(screen.getByText('Gateway degraded')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Details' }));
  expect(screen.getByText('store').parentElement?.textContent).toContain('storage unavailable');
  expect(screen.queryByText('database')).toBeNull();
  fireEvent.click(screen.getByTitle('Retry'));
  expect(refetch).toHaveBeenCalledOnce();
  queries.ready.mockReturnValue({ data: { ready: false, reason: 'maintenance' } });
  view.rerender(<HealthBanner />);
  expect(screen.getByText('Gateway unavailable')).toBeDefined();
  expect(screen.getByText(/Not ready at \/api\/ready/).textContent).toContain('maintenance');
  expect(screen.queryByText('Gateway degraded')).toBeNull();
});

// case: S-120.7
// case: S-125.4
it('shows recovery commands only while the gateway is not ready', () => {
  queries.health.mockReturnValue({ error: new Error('offline') });
  queries.ready.mockReturnValue({ data: { ready: false } });
  const dashboard = <><HealthBanner /><SystemResourcesWidget /></>;
  const view = render(dashboard);
  expect(screen.getByText('Gateway unavailable')).toBeDefined();
  expect(screen.getByText(/kb-create status/).textContent).toContain('kb-create doctor');
  queries.ready.mockReturnValue({ data: { ready: true } });
  view.rerender(<><HealthBanner /><SystemResourcesWidget /></>);
  expect(screen.getByText('Gateway health details unavailable')).toBeDefined();
  expect(screen.getByText(/Could not load health details from \/api\/observability\/health/)).toBeDefined();
  expect(screen.getByTitle('Retry')).toBeDefined();
  expect(screen.queryByText(/Not ready at|kb-create doctor/)).toBeNull();
  expect(screen.getByText('Gateway Process Resources')).toBeDefined();
});

// case: S-120.11
it('retains the gateway identity without inventing zero resource readings', () => {
  queries.health.mockReturnValue({ data: { snapshot: { status: 'healthy', instanceId: 'gateway-one' } } });
  render(<SystemResourcesWidget />);
  expect(screen.getByText('gateway-one')).toBeDefined();
  expect(screen.getByText('Gateway process resource metrics are unavailable')).toBeDefined();
  expect(screen.queryByText(/^0(?: B|%| ms)?$/)).toBeNull();
});

// case: S-120.12
it('distinguishes empty inventory and sparse cumulative samples from failed history', () => {
  queries.history.mockImplementation((_, { metric }) => ({
    data: metric === 'requests' ? [{ timestamp: 1000, value: 10 }, { timestamp: 2000, value: 20 }]
      : [{ timestamp: 3000, value: 2 }],
  }));
  const view = render(<MemoryRouter><PluginHealthWidget /><ActivityTimelineWidget /></MemoryRouter>);
  expect(screen.getByText('No plugins discovered')).toBeDefined();
  expect(screen.getByText('Requests (cumulative 20)')).toBeDefined();
  expect(screen.getByText('Errors (cumulative 2)')).toBeDefined();
  expect(JSON.parse(screen.getByLabelText('Area chart data').textContent ?? '')).toEqual([
    { time: expect.any(String), type: 'Requests', value: 10 },
    { time: expect.any(String), type: 'Requests', value: 20 },
    { time: expect.any(String), type: 'Errors', value: 2 },
  ]);
  queries.history.mockReturnValue({ isError: true });
  view.rerender(<MemoryRouter><ActivityTimelineWidget /></MemoryRouter>);
  expect(screen.getByText('Failed to load metrics')).toBeDefined();
  expect(screen.queryByText(/cumulative/)).toBeNull();
});

// case: S-120.6
it('opens an empty bell and selects the persisted error with its log identity', async () => {
  const notification = {
    id: 'notice', logId: 'log-1206', timestamp: new Date().toISOString(), level: 'error' as const,
    message: 'storage failed', plugin: '@kb-labs/workflow', executionId: '0123456789abcdef', read: false,
  };
  const handlers = {
    onMarkAsRead: vi.fn(), onMarkAllAsRead: vi.fn(), onClearAll: vi.fn(),
    onClearNotification: vi.fn(), onNotificationClick: vi.fn(),
  };
  const view = render(<MemoryRouter><KBNotificationBell {...handlers} notifications={[]} unreadCount={0} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /Notifications/ }));
  expect(await screen.findByText('No critical logs')).toBeDefined();
  view.rerender(<MemoryRouter><KBNotificationBell {...handlers} notifications={[notification]} unreadCount={1} /></MemoryRouter>);
  expect(await screen.findByText('ERROR')).toBeDefined();
  expect(screen.getByText('@kb-labs/workflow')).toBeDefined();
  expect(screen.getByText(/01234567/).textContent).not.toContain('89abcdef');
  fireEvent.click(screen.getByText('storage failed'));
  expect(handlers.onNotificationClick).toHaveBeenCalledWith(notification);
});
