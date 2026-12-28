import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ReliabilityAnalyticsResponse } from '../../../src/contracts/schema/reliability.schema.js';

let mockReliabilityData: ReliabilityAnalyticsResponse | undefined;

vi.mock('@kb-labs/sdk/studio', () => ({
  useData: () => ({ data: mockReliabilityData, refetch: async () => undefined }),
  useMutateData: () => ({ mutateAsync: vi.fn() }),
  useAsyncAction: () => ({ run: vi.fn(), isPending: false, error: null }),
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, unknown>, fallback?: string) => fallback ?? _key,
  }),
  UIButton: ({
    children,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) =>
    React.createElement('button', { type: 'button', 'aria-label': rest['aria-label'] }, children),
  UIIcon: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name }),
}));

import NavigationPanel from '../../../src/studio/NavigationPanel.js';

const DESTINATIONS = [
  { id: 'release.overview', label: 'Releases', path: '/p/release' },
  { id: 'release.versions', label: 'Versions', path: '/p/release/versions' },
  { id: 'release.reliability', label: 'Reliability', path: '/p/release/reliability' },
  { id: 'release.prepare', label: 'Prepare', path: '/p/release/prepare' },
  { id: 'release.settings', label: 'Settings', path: '/p/release/settings' },
];

describe('NavigationPanel (S-466.4)', () => {
  it('renders only the 3 primary release destinations, marks active route, and shows honest degraded dot on 27% first-pass', () => {
    mockReliabilityData = {
      storageStatus: 'available',
      healthState: 'ok',
      healthTone: 'error',
      window: '30d',
      windowStart: '2026-11-27T00:00:00.000Z',
      windowEnd: '2026-12-27T00:00:00.000Z',
      lastSyncedAt: '2026-12-27T00:00:00.000Z',
      stale: false,
      minSampleSize: 5,
      sampleSize: 56,
      repo: 'acme/demo',
      metrics: {
        sampleSize: 56,
        firstPassSuccessRate: { value: 15 / 56, numerator: 15, denominator: 56 },
        effectiveSuccessRate: { value: 0.68, numerator: 38, denominator: 56 },
        retryRecoveryRate: { value: 0.5, numerator: 5, denominator: 10 },
        changeFailureRate: { value: 0.1, numerator: 1, denominator: 10 },
        rollbackCount: 0,
        rollbackSuccessRate: { value: null, numerator: 0, denominator: 0 },
        medianMs: 60_000,
        p95Ms: 120_000,
        maxMs: 180_000,
      },
      priorWindowMetrics: null,
      deltas: null,
      matrix: [],
      failureTaxonomy: [],
      executions: [],
    };

    const html = renderToStaticMarkup(
      React.createElement(NavigationPanel, {
        pathname: '/p/release/prepare',
        projectId: null,
        search: '',
        destinations: DESTINATIONS,
        navigate: () => undefined,
      }),
    );

    expect(html).toContain('Releases');
    expect(html).toContain('Reliability');
    expect(html).toContain('Settings');
    expect(html).not.toContain('>Versions<');
    expect(html).not.toContain('>Prepare<');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('27%');
    expect(html).toContain('Degraded · 27%');
    expect(html).toContain('kb-rel-nav-dot--error');
    expect(html).toContain('kb-rel-nav-meta--error');
    expect(html).not.toContain('Healthy · 27%');
  });
});
