import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';
import type { QAOverviewResponse } from '../../../contracts/index.js';
import type { QAUrlState } from '../../utils/url-state.js';

const { useDataMock, urlStateRef } = vi.hoisted(() => ({
  useDataMock: vi.fn(),
  urlStateRef: {
    current: {
      view: 'workspace',
      tab: 'overview',
      slice: 'all',
      module: '',
      status: '',
      q: '',
      caseId: '',
      runId: '',
      proposalId: '',
    } as QAUrlState,
  },
}));

vi.mock('../../utils/url-state.js', () => ({
  useQAUrlState: () => ({
    state: urlStateRef.current,
    updateUrl: vi.fn(),
  }),
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkStudio>();
  return {
    ...actual,
    UITabs: ({ items }: { items: Array<{ key: string; label: React.ReactNode }> }) => (
      <div role="tablist">
        {items.map((item) => (
          <span key={item.key} role="tab">
            {item.label}
          </span>
        ))}
      </div>
    ),
    useData: (...args: unknown[]) => useDataMock(...args),
    usePermissions: () => ({
      permissions: ['*'],
      hasPermission: () => true,
    }),
    useProjectScope: () => 'prj_test',
    usePluginScope: () => ({ pluginId: '@kb-labs/qa', projectId: 'prj_test' }),
    useShellBack: () => undefined,
    useContainerSize: () => ({ ref: { current: null }, width: 1280, height: 800 }),
    useMediaQuery: () => false,
    usePluginI18n: () => ({
      locale: 'en',
      t: (_key: string, params?: Record<string, string | number>, fallback?: string) => {
        const base = fallback ?? _key;
        return params
          ? base.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? ''))
          : base;
      },
      formatError: (_c: string, _p?: unknown, fb?: { message?: string; hint?: string }) => ({
        message: fb?.message ?? 'Error',
        hint: fb?.hint,
      }),
    }),
  };
});

import QAPage from '../QAPage.js';

const overviewFixture: QAOverviewResponse = {
  schema: 'kb.qa-overview/v2',
  generatedAt: '2026-12-29T20:00:00.000Z',
  sourceRevision: 'abc123456789',
  policyDigest: 'pol_1',
  catalogDigest: 'cat_1',
  completeness: 'complete',
  verdict: 'blocked',
  defaultScope: 'release',
  attentionMode: 'pending',
  failOnSkipped: true,
  profiles: {},
  counts: {
    totalCases: 10,
    inReleaseCases: 5,
    verifiedReleaseCases: 4,
    releaseBlockerCases: 1,
    unverifiedAllCases: 3,
    verifiedAllCases: 4,
    outsideReleaseCases: 3,
    releaseDebtCases: 1,
    backlogCases: 1,
    internalCases: 1,
    unclassifiedCases: 0,
    archivedCases: 2,
    totalSteps: 12,
    releaseObligations: 10,
    verifiedObligations: 8,
    unmappedSurfaces: 1,
    quarantinedClaims: 0,
    pendingProposals: 2,
  },
  diagnostics: [],
  pendingReviews: [],
  modules: [],
};

describe('QAPage workspace frame and settings route switching', () => {
  beforeEach(() => {
    useDataMock.mockReset();
  });

  // case: S-477.4
  // case: S-477.5
  it('renders single-page tabs with Review (N) count and switches to SettingsView on ?view=settings', () => {
    urlStateRef.current = {
      view: 'workspace',
      tab: 'overview',
      slice: 'all',
      module: '',
      status: '',
      q: '',
      caseId: '',
      runId: '',
      proposalId: '',
    };
    useDataMock.mockImplementation((endpoint: string) => {
      if (endpoint === '/v1/plugins/qa/overview') {
        return { data: overviewFixture, isLoading: false, isError: false, error: null, refetch: vi.fn() };
      }
      return { data: undefined, isLoading: true, isError: false, error: null, refetch: vi.fn() };
    });

    const workspaceHtml = renderToStaticMarkup(<QAPage />);
    expect(workspaceHtml).toContain('Overview');
    expect(workspaceHtml).toContain('Cases');
    expect(workspaceHtml).toContain('Runs');
    expect(workspaceHtml).toContain('Review (2)');
    expect(workspaceHtml).toContain('All cases');

    urlStateRef.current = {
      ...urlStateRef.current,
      view: 'settings',
    };
    const settingsHtml = renderToStaticMarkup(<QAPage />);
    expect(settingsHtml).toContain('QA settings');
  });
});
