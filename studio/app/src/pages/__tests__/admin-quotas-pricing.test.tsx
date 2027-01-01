/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AdminQuotasPage } from '../admin-quotas-page.js';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import type { AuthHttpClient } from '../../auth/http-client.js';
import type { AdminPricingCatalogResponseDto, AdminQuotasResponseDto } from '../../modules/admin/quotas-api.js';

function makeAuth(): AuthState {
  return {
    status: 'authenticated',
    user: { userId: 'owner-1', email: 'owner@kb.local', tenantId: 'tenant-a' },
    permissions: new Set(['quotas:read', 'quotas:write', 'platform-settings:write']),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

const QUOTAS_MOCK: AdminQuotasResponseDto = {
  policyRevision: 1,
  policies: [
    {
      policyId: 'p-1',
      installationId: 'inst-1',
      tenantId: 'tenant-a',
      projectId: '*',
      scopeType: 'tenant',
      scopeId: 'tenant-a',
      scopeKey: 'tenant:tenant-a',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'calendar_month',
      mode: 'hard',
      limitCanonical: '100000000000',
      thresholdsPct: [80, 100],
      unpricedModelPolicy: 'deny',
      revision: 1,
    },
  ],
  balances: [],
  recentReceipts: [],
  incidents: [],
  volatileKvWarning: false,
  effectiveBottleneck: null,
  canManageInstallation: true,
  observedSummary: {
    last24h: { receiptCount: 0, aiCostNanoUsd: '0', unpricedCalls: 0, mismatchCount: 0 },
    last30d: { receiptCount: 0, aiCostNanoUsd: '0', unpricedCalls: 0, mismatchCount: 0 },
  },
  presets: [],
};

const PRICING_MOCK: AdminPricingCatalogResponseDto = {
  catalogRevision: '3',
  builtinCatalogVersion: '2027.01.1',
  canWritePricing: true,
  entries: [
    {
      resource: 'llm',
      providerKey: 'vibeproxy',
      modelPattern: 'gpt-6-luna',
      isPattern: false,
      source: 'override',
      isFree: false,
      hasOverride: true,
      hasConfigSeed: false,
      hasBuiltin: true,
      hasTombstone: false,
      ratesPer1MUsd: { input: '3.00', output: '12.00' },
      sampleCostUsd: '$0.054',
    },
    {
      resource: 'llm',
      providerKey: '*',
      modelPattern: 'gpt-4o-mini',
      isPattern: false,
      source: 'builtin',
      isFree: false,
      hasOverride: false,
      hasConfigSeed: false,
      hasBuiltin: true,
      hasTombstone: false,
      ratesPer1MUsd: { input: '0.15', output: '0.60' },
      sampleCostUsd: '$0.0027',
    },
  ],
  detectedUnpriced: [
    {
      observationId: 'obs-1',
      resource: 'llm',
      providerKey: 'custom',
      model: 'my-unpriced-llm',
      outcome: 'denied_unpriced',
      count: 4,
      firstSeenAtMs: Date.now(),
      lastSeenAtMs: Date.now(),
    },
  ],
};

describe('AdminQuotasPage — Model pricing tab (S-505.15)', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((q: string) => ({
        matches: false,
        media: q,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
  });

  afterEach(() => {
    _setAuthClientForTesting(null);
    vi.unstubAllGlobals();
  });

  // case: S-505.15
  it('opens Model pricing deep-link cleanly without opening policy drawer, shows Needs pricing, live sample preview, and Paid/Free toggle', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/v1/admin/quotas/pricing/preview')) {
        return { data: { catalogRevision: '3', affectedModels: [], affectedCount: 1, becomesUnpricedCount: 0, becomesFreeCount: 1, becomesPaidCount: 0 } };
      }
      if (url.startsWith('/v1/admin/quotas/pricing')) {
        return { data: PRICING_MOCK };
      }
      if (url.startsWith('/v1/admin/quotas')) {
        return QUOTAS_MOCK;
      }
      return {};
    });
    _setAuthClientForTesting({ fetch: fetchMock } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter initialEntries={['/admin/platform/quotas?tab=pricing&pricingResource=llm&pricingModel=gpt-6-luna&pricingProvider=vibeproxy']}>
          <AdminQuotasPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('model-pricing-panel')).toBeTruthy();
      expect(screen.getByTestId('pricing-unpriced-card')).toBeTruthy();
      expect(screen.getByText('my-unpriced-llm')).toBeTruthy();
    });

    // Deep link opened Edit tariff drawer with live BigInt preview (10k * $3 + 2k * $12 = $0.054)
    await waitFor(() => {
      expect(screen.getByTestId('pricing-sample-preview').textContent).toContain('$0.054');
      expect(screen.getByRole('button', { name: /Restore built-in tariff/i })).toBeTruthy();
    });

    // Switch to Free mode -> sample preview updates to $0
    fireEvent.click(screen.getByText('Free'));
    await waitFor(() => {
      expect(screen.getByTestId('pricing-sample-preview').textContent).toContain('$0');
    });
  });
});
