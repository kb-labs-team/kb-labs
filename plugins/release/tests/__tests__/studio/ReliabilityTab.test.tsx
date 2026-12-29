import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReliabilityAnalyticsResponse } from '../../../src/contracts/schema/reliability.schema.js';

let mockQueryState: {
  data: ReliabilityAnalyticsResponse | undefined;
  isLoading: boolean;
  error: unknown;
  refetch: () => Promise<void>;
};

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  MEDIA_QUERIES: { mobile: '(max-width: 768px)' },
  useMediaQuery: () => false,
  useChartColors: () => ({ getColor: (idx: number) => `#00000${idx % 10}` }),
  useData: () => mockQueryState,
  useMutateData: () => ({ mutateAsync: vi.fn() }),
  useAsyncAction: () => ({ run: vi.fn(), isPending: false, error: null }),
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, unknown>, fallback?: string) => fallback ?? _key,
  }),
  formatErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  formatShortSha: (sha: string, len = 7) => sha.slice(0, len),
  UIAlert: ({ message, description }: { message?: string; description?: string }) =>
    React.createElement('div', { 'data-ui': 'alert' }, message, description),
  UIButton: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', { type: 'button' }, children),
  UIChartCard: ({
    title,
    empty,
    emptyTitle,
    children,
  }: {
    title?: string;
    empty?: boolean;
    emptyTitle?: string;
    children?: React.ReactNode;
  }) =>
    React.createElement(
      'section',
      { 'data-ui': 'chart-card' },
      React.createElement('h3', null, title),
      empty ? emptyTitle : children,
    ),
  UIEmptyState: ({ description }: { description?: string }) =>
    React.createElement('div', { 'data-ui': 'empty' }, description),
  UIErrorState: ({ title, description }: { title?: string; description?: string }) =>
    React.createElement('div', { 'data-ui': 'error' }, title, description),
  UIFilterBar: ({ primary, actions }: { primary?: React.ReactNode; actions?: React.ReactNode }) =>
    React.createElement('div', { 'data-ui': 'filter-bar' }, primary, actions),
  UIIcon: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name }),
  UIMetricStrip: ({
    metrics,
  }: {
    metrics: Array<{ key: string; label: string; value: string; hint?: string }>;
  }) =>
    React.createElement(
      'div',
      { 'data-ui': 'metric-strip' },
      metrics.map((m) =>
        React.createElement('div', { key: m.key }, `${m.label}:${m.value}${m.hint ? `:${m.hint}` : ''}`),
      ),
    ),
  UISegmented: ({ options }: { options: Array<{ label: string; value: string }> }) =>
    React.createElement('div', { 'data-ui': 'segmented' }, options.map((o) => o.label).join('|')),
  UISelect: ({ placeholder }: { placeholder?: string }) =>
    React.createElement('span', { 'data-ui': 'select' }, placeholder),
  UISkeleton: () => React.createElement('div', { 'data-ui': 'skeleton' }),
  UISkeletonDashboard: () => React.createElement('div', { 'data-ui': 'skeleton' }),
  UIStatusMark: ({ ariaLabel }: { ariaLabel?: string }) =>
    React.createElement('span', { 'data-ui': 'status-mark' }, ariaLabel),
  UITable: ({ dataSource }: { dataSource: Array<{ key: string; operation: string; track: string }> }) =>
    React.createElement(
      'table',
      { 'data-ui': 'table' },
      React.createElement(
        'tbody',
        null,
        dataSource.map((row) =>
          React.createElement('tr', { key: row.key }, React.createElement('td', null, `${row.operation}:${row.track}`)),
        ),
      ),
    ),
  UITag: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('span', { 'data-ui': 'tag' }, children),
  UITimestamp: ({ value }: { value: string }) =>
    React.createElement('time', { dateTime: value }, value),
  UIDrawer: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
    open ? React.createElement('aside', { 'data-ui': 'drawer' }, children) : null,
  UIAccordion: () => null,
  UICodeBlock: ({ code }: { code: string }) => React.createElement('pre', null, code),
  UICopyButton: () => null,
  UIKeyValueList: () => null,
}));

import { ReliabilityTab } from '../../../src/studio/components/ReliabilityTab.js';

function makeExecution(idx: number) {
  return {
    executionId: `exec_${idx}`,
    projectScope: 'root',
    provider: 'github-actions' as const,
    repo: 'acme/demo',
    externalRunId: String(1000 + idx),
    operation: 'publish' as const,
    track: 'npm' as const,
    channel: 'canary' as const,
    version: `2.0.${idx}-canary.1`,
    startedAt: '2026-12-27T10:00:00.000Z',
    completedAt: '2026-12-27T10:02:00.000Z',
    durationMs: 120_000,
    attemptCount: idx === 0 ? 2 : 1,
    firstAttemptOutcome: idx === 0 ? ('failure' as const) : ('success' as const),
    finalOutcome: 'success' as const,
    recoveredOnRetry: idx === 0,
    isRollback: false,
    syncedAt: '2026-12-27T11:00:00.000Z',
    attempts: [],
    events: [],
  };
}

beforeEach(() => {
  mockQueryState = {
    data: undefined,
    isLoading: false,
    error: null,
    refetch: async () => undefined,
  };
});

describe('ReliabilityTab (S-465.5)', () => {
  it('renders honest storage unavailable state without fabricating metrics', () => {
    mockQueryState.data = {
      storageStatus: 'unavailable',
      healthState: 'degraded',
      window: '30d',
      windowStart: '2026-11-27T12:00:00.000Z',
      windowEnd: '2026-12-27T12:00:00.000Z',
      lastSyncedAt: null,
      stale: true,
      minSampleSize: 5,
      sampleSize: 0,
      repo: 'acme/demo',
      metrics: null,
      priorWindowMetrics: null,
      deltas: null,
      matrix: [],
      failureTaxonomy: [],
      executions: [],
    };

    const html = renderToStaticMarkup(React.createElement(ReliabilityTab));
    expect(html).toContain('Reliability storage unavailable');
    expect(html).toContain('kb-rel-kpi-grid');
    expect(html).toContain('First-pass success');
    expect(html).toContain('kb-rel-kpi-value--muted">—</span><span class="kb-rel-kpi-label">First-pass success</span>');
  });

  it('renders explicit denominators, taxonomy, matrix, and caps recent executions at 6', () => {
    mockQueryState.data = {
      storageStatus: 'available',
      healthState: 'ok',
      window: '30d',
      windowStart: '2026-11-27T12:00:00.000Z',
      windowEnd: '2026-12-27T12:00:00.000Z',
      lastSyncedAt: '2026-12-27T11:00:00.000Z',
      stale: false,
      minSampleSize: 5,
      sampleSize: 8,
      repo: 'acme/demo',
      metrics: {
        sampleSize: 8,
        firstPassSuccessRate: { value: 0.75, numerator: 6, denominator: 8 },
        effectiveSuccessRate: { value: 0.875, numerator: 7, denominator: 8 },
        retryRecoveryRate: { value: 0.5, numerator: 1, denominator: 2 },
        changeFailureRate: { value: 0.125, numerator: 1, denominator: 8 },
        rollbackCount: 0,
        rollbackSuccessRate: { value: null, numerator: 0, denominator: 0 },
        medianMs: 120_000,
        p95Ms: 240_000,
        maxMs: 300_000,
      },
      priorWindowMetrics: null,
      deltas: {
        firstPassSuccessRate: 0.1,
        effectiveSuccessRate: null,
        retryRecoveryRate: null,
        changeFailureRate: null,
        medianMs: null,
      },
      matrix: [
        {
          key: 'publish:npm',
          operation: 'publish',
          track: 'npm',
          sampleSize: 8,
          firstPassSuccessRate: { value: 0.75, numerator: 6, denominator: 8 },
          effectiveSuccessRate: { value: 0.875, numerator: 7, denominator: 8 },
          retryRecoveryRate: { value: 0.5, numerator: 1, denominator: 2 },
          recoveredCount: 1,
          failureCount: 1,
          rollbackCount: 0,
          medianMs: 120_000,
          p95Ms: 240_000,
          maxMs: 300_000,
          topFailureClass: 'ci-infrastructure',
        },
      ],
      failureTaxonomy: [
        {
          failureClass: 'ci-infrastructure',
          count: 1,
          share: 1,
          topSummary: 'Runner disconnected',
        },
      ],
      executions: Array.from({ length: 8 }, (_, i) => makeExecution(i)),
    };

    const html = renderToStaticMarkup(React.createElement(ReliabilityTab));
    expect(html).toContain('75% (6/8)');
    expect(html).toContain('publish:npm');
    expect(html).toContain('CI infrastructure');
    expect(html).toContain('Runner disconnected');
    expect(html).toContain('Recovered on retry');
    expect(html).toContain('Rollbacks 0');
    expect(html).not.toContain('— (n=0)');
    expect(html).toContain('Production only');
    expect(html).toContain('Configure rules');
    expect(html).toContain('Show all (8)');
    expect(html).toContain('v2.0.5-canary.1');
    expect(html).not.toContain('v2.0.6-canary.1');
  });
});
