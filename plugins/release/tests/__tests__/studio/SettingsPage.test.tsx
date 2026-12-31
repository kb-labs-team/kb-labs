import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ReleaseSettingsResponse } from '../../../src/contracts/schema/settings.schema.js';

let mockSettingsState: {
  data: ReleaseSettingsResponse | undefined;
  isLoading: boolean;
  error: unknown;
  refetch: () => Promise<void>;
};

vi.mock('@kb-labs/sdk/studio', () => ({
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, unknown>, fallback?: string) => fallback ?? _key,
  }),
  useData: () => mockSettingsState,
  useMutateData: () => ({ mutateAsync: vi.fn() }),
  useAsyncAction: () => ({ run: vi.fn(), isPending: false, error: null }),
  formatErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  UIAccordion: ({ items }: { items: Array<{ key: string; label: string; children: React.ReactNode }> }) =>
    React.createElement('div', null, items.map((i) => React.createElement('div', { key: i.key }, i.label))),
  UIAlert: ({ message }: { message?: string }) => React.createElement('div', null, message),
  UIButton: ({ children, disabled }: { children?: React.ReactNode; disabled?: boolean }) =>
    React.createElement('button', { type: 'button', disabled }, children),
  UICodeBlock: ({ code }: { code: string }) => React.createElement('pre', null, code),
  UIEmptyState: ({ description }: { description?: string }) => React.createElement('div', null, description),
  UIErrorState: ({ title }: { title?: string }) => React.createElement('div', null, title),
  UIField: ({ label, children }: { label?: string; children?: React.ReactNode }) =>
    React.createElement('label', null, label, children),
  UIIcon: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name }),
  UIInput: ({ value, placeholder }: { value?: string; placeholder?: string }) =>
    React.createElement('input', { value: value ?? '', placeholder, readOnly: true }),
  UIInputNumber: ({ value }: { value?: number }) =>
    React.createElement('input', { type: 'number', value: value ?? 0, readOnly: true }),
  UIPage: ({ width, children }: { width?: string; children?: React.ReactNode }) =>
    React.createElement('main', { 'data-width': width }, children),
  UIPageHeader: ({
    title,
    actions,
  }: {
    title?: string;
    actions?: React.ReactNode;
  }) => React.createElement('header', null, React.createElement('h1', null, title), actions),
  UISegmented: ({ options }: { options: Array<{ label: string; value: string }> }) =>
    React.createElement('div', null, options.map((o) => o.label).join('|')),
  UISelect: () => React.createElement('select'),
  UISkeleton: () => React.createElement('div', { 'data-ui': 'skeleton' }),
  UISkeletonList: () => React.createElement('div', { 'data-ui': 'skeleton' }),
  UIStatusMark: ({ label }: { label?: string }) => React.createElement('span', null, label),
  UISwitch: ({ label }: { label?: string }) => React.createElement('span', null, label),
  UITag: ({ children }: { children?: React.ReactNode }) => React.createElement('span', null, children),
  UITimestamp: ({ value }: { value: string }) => React.createElement('time', null, value),
}));

import SettingsPage from '../../../src/studio/pages/SettingsPage.js';

describe('SettingsPage (S-466.1)', () => {
  it('renders loading skeleton before settings arrive', () => {
    mockSettingsState = {
      data: undefined,
      isLoading: true,
      error: null,
      refetch: async () => undefined,
    };
    const html = renderToStaticMarkup(React.createElement(SettingsPage));
    expect(html).toContain('data-ui="skeleton"');
    expect(html).toContain('Save changes');
  });

  it('renders error panel on fetch failure', () => {
    mockSettingsState = {
      data: undefined,
      isLoading: false,
      error: new Error('Boom'),
      refetch: async () => undefined,
    };
    const html = renderToStaticMarkup(React.createElement(SettingsPage));
    expect(html).toContain('Could not load release settings');
  });

  it('renders calm 3-block settings layout with collapsed Advanced settings', () => {
    mockSettingsState = {
      data: {
        settings: {
          repository: 'acme/platform',
          channels: {
            stableTag: 'latest',
            canaryTag: 'canary',
            requireApproval: true,
            requireSmokeBeforePromote: true,
          },
          reliability: {
            minSampleSize: 5,
            staleAfterHours: 24,
            maxSyncRuns: 60,
            maxJobDetailFetches: 15,
            cfrScope: 'production',
            eligibleRerunJobs: [],
            workflowMappings: [],
          },
        },
        detectedRepo: 'acme/platform',
        readiness: {
          githubAuthAvailable: true,
          documentDatabaseAvailable: true,
        },
        updatedAt: '2026-12-27T10:00:00.000Z',
        checksSummary: [],
        flowsSummary: [],
      },
      isLoading: false,
      error: null,
      refetch: async () => undefined,
    };
    const html = renderToStaticMarkup(React.createElement(SettingsPage));
    expect(html).toContain('<h2 class="kb-rel-surface-title">Repository</h2>');
    expect(html).toContain('<h2 class="kb-rel-surface-title">Workflows &amp; Tracks</h2>');
    expect(html).toContain('<h2 class="kb-rel-surface-title">Channels &amp; Approvals</h2>');
    expect(html).toContain('Advanced settings');
    // Collapsed accordion mock only renders labels, so low-level knobs are not visible by default
    expect(html).not.toContain('Max job detail fetches');
    expect(html).not.toContain('Checks &amp; Flows');
    expect(html).not.toContain('Reliability &amp; Retry Policy');
  });
});
