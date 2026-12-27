/** @vitest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { errorCatalog } from '@kb-labs/sdk/errors';
import EventsPage from '../src/studio/events-page';
import OverviewPage from '../src/studio/overview-page';

if (!window.matchMedia) {
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({
    matches: false, media, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
}

const query = vi.hoisted(() => ({ refetch: vi.fn(), useData: vi.fn() }));
vi.mock('@kb-labs/sdk/studio', async () => ({
  ...await vi.importActual<typeof import('@kb-labs/sdk/studio')>('@kb-labs/sdk/studio'),
  usePluginI18n: () => ({ locale: 'en', t: (_key: string, _params: unknown, fallback: string) => fallback }),
  useNavigation: () => ({ navigate: vi.fn() }),
  useData: query.useData,
}));

// case: S-125.5
it('names the unavailable Analytics source and offers diagnosis and retry', () => {
  query.useData.mockReturnValue({ error: new Error('offline'), refetch: query.refetch });
  render(<OverviewPage />);
  expect(screen.getByText('Analytics source unavailable')).toBeDefined();
  expect(screen.getByText('Source: REST API analytics endpoint.')).toBeDefined();
  expect(screen.getByText('kb-create doctor --platform-root <platform-root>')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(query.refetch).toHaveBeenCalledOnce();
});

// case: S-121.8
it('preserves the catalog guidance instead of showing zero measurements', () => {
  const entry = errorCatalog.codes.find(item => item.code === 'KB_ANALYTICS_STATS_UNSUPPORTED')!;
  query.useData.mockReturnValue({ error: new Error(`${entry.code}: ${entry.message} ${entry.hint}`) });
  render(<OverviewPage />);
  expect(screen.getByText(/KB_ANALYTICS_STATS_UNSUPPORTED/).textContent).toContain(entry.hint);
  expect(screen.queryByText('Total Events')).toBeNull();
});

// case: S-275.1
it('shows the volatile persistence notice alongside actual aggregate counts', () => {
  const notice = errorCatalog.codes.find(item => item.code === 'KB_ANALYTICS_PERSISTENCE_VOLATILE')!;
  query.useData.mockReturnValue({ data: {
    stats: { totalEvents: 37, byType: {}, bySource: {}, byActor: {}, persistence: { kind: 'ephemeral', notice } },
    llm: { calls: 0 }, embeddings: { calls: 0 },
  } });
  render(<OverviewPage />);
  expect(screen.getByText('Total Events')).toBeDefined();
  expect(screen.getByText('37')).toBeDefined();
  expect(screen.getByText(notice.message)).toBeDefined();
  expect(screen.getByText(notice.hint)).toBeDefined();
});

// case: S-121.16
it('opens the exact long event and retains the unbroken identifiers in detail', async () => {
  const type = 'llm.completion.completed.with.a.long.event.type.for.layout';
  const product = '@kb-labs/a-very-long-project-source-name-for-layout-verification';
  const summary = {
    id: 'long-event', type, source: { product, version: '1.0.0' }, ts: '2026-12-15T12:00:00.000Z',
    runId: 'run-' + 'x'.repeat(160), actor: { type: 'user', name: 'actor-' + 'y'.repeat(160) },
  };
  query.useData.mockImplementation((path: string, options?: { params?: { detailId?: string } }) => {
    if (path.endsWith('/overview')) {
      return { data: { stats: { byType: { [type]: 1 }, bySource: { [product]: 1 } } } };
    }
    const row = options?.params?.detailId === summary.id
      ? { ...summary, payload: { userAgent: 'Mozilla/5.0 ' + 'LongUserAgent'.repeat(90) } } : summary;
    return { data: { events: [row], total: 1, hasMore: false } };
  });
  render(<EventsPage />);
  fireEvent.click(screen.getByRole('button', { name: type }));
  const detail = await screen.findByRole('dialog');
  expect(detail.textContent).toContain(summary.runId);
  expect(detail.textContent).toContain(summary.actor.name);
  expect(detail.textContent).toContain(product);
  expect(detail.textContent).toContain('userAgent');
});
