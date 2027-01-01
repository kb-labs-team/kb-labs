/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AdminQuotasPage } from '../admin-quotas-page.js';
import { AccountQuotasPage } from '../account-quotas-page.js';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import type { AuthHttpClient } from '../../auth/http-client.js';
import type { AdminQuotasResponseDto } from '../../modules/admin/quotas-api.js';

function makeAuth(overrides?: {
  permissions?: Set<string>;
  localOperator?: boolean;
}): AuthState {
  return {
    status: 'authenticated',
    user: {
      userId: overrides?.localOperator ? 'local-op' : 'admin-1',
      email: 'admin@kblabs.dev',
      tenantId: 'tenant-a',
      ...(overrides?.localOperator
        ? { principalKind: 'local', accessMode: 'local' }
        : {}),
    },
    permissions: overrides?.permissions ?? new Set(['quotas:read', 'quotas:write']),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

function makePresetCatalog(): AdminQuotasResponseDto['presets'] {
  return [
    {
      presetId: 'monitor-only',
      label: 'Monitor only',
      description: 'Warn mode',
      policies: [
        {
          scopeType: 'tenant',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'warn',
          limitCanonical: '500000000000',
          thresholdsPct: [50, 80, 100],
          unpricedModelPolicy: 'deny',
        },
      ],
    },
    {
      presetId: 'balanced-team',
      label: 'Balanced Team',
      description: 'Balanced',
      policies: [
        {
          scopeType: 'tenant',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'hard',
          limitCanonical: '250000000000',
          thresholdsPct: [80, 100],
          unpricedModelPolicy: 'deny',
        },
      ],
    },
    {
      presetId: 'strict-sandbox',
      label: 'Strict Sandbox',
      description: 'Strict',
      policies: [
        {
          scopeType: 'tenant',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'hard',
          limitCanonical: '50000000000',
          thresholdsPct: [50, 80, 100],
          unpricedModelPolicy: 'deny',
        },
      ],
    },
  ];
}

function makePopulatedResponse(overrides: Partial<AdminQuotasResponseDto> = {}): AdminQuotasResponseDto {
  return {
    policies: [
      {
        policyId: 'pol-ai',
        installationId: 'inst-1',
        tenantId: 'tenant-a',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'tenant-a',
        scopeKey: 'ten:tenant-a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: '250000000000',
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
        revision: 3,
      },
      {
        policyId: 'pol-storage',
        installationId: 'inst-1',
        tenantId: 'tenant-a',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'tenant-a',
        scopeKey: 'ten:tenant-a',
        resource: 'storage',
        metric: 'storage.stored_bytes',
        window: 'gauge',
        mode: 'warn',
        limitCanonical: String(10 * 1024 * 1024 * 1024),
        thresholdsPct: [80, 100],
        unpricedModelPolicy: 'deny',
        revision: 3,
      },
    ],
    balances: [
      {
        policyId: 'pol-ai',
        scopeType: 'tenant',
        scopeId: 'tenant-a',
        scopeKey: 'ten:tenant-a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        windowBucketKey: '2027-01',
        resetGeneration: 0,
        mode: 'hard',
        effectiveLimitNano: '250000000000',
        settledNano: '100000000000',
        heldNano: '25000000000',
        availableNano: '125000000000',
        providerMismatchDebtNano: '0',
        policyOverageNano: '0',
        unpricedCalls: 2,
        percentUsed: 50,
        health: 'healthy',
        resetsAt: '2027-02-01T00:00:00.000Z',
      },
      {
        policyId: 'pol-storage',
        scopeType: 'tenant',
        scopeId: 'tenant-a',
        scopeKey: 'ten:tenant-a',
        resource: 'storage',
        metric: 'storage.stored_bytes',
        window: 'gauge',
        windowBucketKey: 'gauge',
        resetGeneration: 0,
        mode: 'warn',
        effectiveLimitNano: String(10 * 1024 * 1024 * 1024),
        settledNano: String(2 * 1024 * 1024 * 1024),
        heldNano: '0',
        availableNano: String(8 * 1024 * 1024 * 1024),
        providerMismatchDebtNano: '0',
        policyOverageNano: '0',
        unpricedCalls: 0,
        percentUsed: 20,
        health: 'healthy',
        resetsAt: '2027-02-01T00:00:00.000Z',
      },
    ],
    recentReceipts: [],
    incidents: [],
    policyRevision: 3,
    volatileKvWarning: false,
    presets: makePresetCatalog(),
    observedSummary: {
      last24h: { receiptCount: 4, aiCostNanoUsd: '5000000000', unpricedCalls: 0, mismatchCount: 0 },
      last30d: { receiptCount: 42, aiCostNanoUsd: '100000000000', unpricedCalls: 2, mismatchCount: 0 },
    },
    effectiveBottleneck: {
      policyId: 'pol-ai',
      scopeType: 'tenant',
      scopeId: 'tenant-a',
      scopeKey: 'ten:tenant-a',
      metric: 'ai.cost_nano_usd',
      mode: 'hard',
      availableNano: '125000000000',
      percentUsed: 50,
      health: 'healthy',
      resetsAt: '2027-02-01T00:00:00.000Z',
      explanation: 'tenant:tenant-a on ai.cost_nano_usd is at 50% utilization.',
    },
    canManageInstallation: false,
    ...overrides,
  };
}

describe('AdminQuotasPage', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
  });

  afterEach(() => {
    _setAuthClientForTesting(null);
    vi.unstubAllGlobals();
  });

  it('renders calm local empty state with observed 24h and 30d consumption', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(
      makePopulatedResponse({
        policies: [],
        balances: [],
        effectiveBottleneck: null,
        policyRevision: 0,
        canManageInstallation: true,
        observedSummary: {
          last24h: { receiptCount: 3, aiCostNanoUsd: '1500000000', unpricedCalls: 0, mismatchCount: 0 },
          last30d: { receiptCount: 19, aiCostNanoUsd: '24000000000', unpricedCalls: 0, mismatchCount: 0 },
        },
      }),
    );
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth({ localOperator: true })}>
        <MemoryRouter>
          <AdminQuotasPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('No limits active — observed local usage')).toBeTruthy();
    expect(screen.getByText('$1.50')).toBeTruthy();
    expect(screen.getByText('$24')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Set personal guardrail/i })).toBeTruthy();
  });

  it('shows error state with retry button on load failure', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('Gateway unavailable'))
      .mockResolvedValueOnce(makePopulatedResponse());
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <AdminQuotasPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('Gateway unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(await screen.findByText('AI Spend')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('renders degraded volatile KV banner, unpriced badge, preset preview + apply + undo monotonic revision', async () => {
    const fetch = vi.fn().mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/v1/admin/quotas' && !init?.method) {
        return Promise.resolve(makePopulatedResponse({ volatileKvWarning: true }));
      }
      if (path === '/v1/admin/quotas/presets/strict-sandbox/preview') {
        return Promise.resolve({
          preset: makePresetCatalog()[2],
          diff: [
            {
              action: 'update',
              scopeKey: 'ten:tenant-a',
              before: {
                policyId: 'pol-ai',
                mode: 'hard',
                window: 'calendar_month',
                limitCanonical: '250000000000',
              },
              after: makePresetCatalog()[2]!.policies[0]!,
            },
          ],
        });
      }
      if (path === '/v1/admin/quotas/presets/strict-sandbox') {
        return Promise.resolve({ policyRevision: 4 });
      }
      if (path === '/v1/admin/quotas/undo') {
        return Promise.resolve({ policyRevision: 5 });
      }
      return Promise.resolve(makePopulatedResponse({ volatileKvWarning: true, policyRevision: 5 }));
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <AdminQuotasPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('AI Spend')).toBeTruthy();
    expect(screen.getByText(/volatile memory mode/i)).toBeTruthy();
    expect(screen.getByText('2 unpriced')).toBeTruthy();
    expect(screen.getByTestId('quota-policy-revision').textContent).toContain('3');

    // Preview & apply Strict Sandbox preset
    fireEvent.click(screen.getByRole('button', { name: 'Strict Sandbox' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('$50')).toBeTruthy();
    expect(within(dialog).getByText('$250')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply preset' }));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/v1/admin/quotas/presets/strict-sandbox',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Undo / Restore previous revision shows monotonic policyRevision 5
    fireEvent.click(screen.getByRole('button', { name: /Restore previous revision/i }));
    expect(await screen.findByText(/now revision 5/i)).toBeTruthy();
  });

  it('distinguishes empty backtest history from $0 observed spend inside editor drawer', async () => {
    const fetch = vi.fn().mockImplementation((path: string) => {
      if (path === '/v1/admin/quotas') {
        return Promise.resolve(makePopulatedResponse());
      }
      if (path.startsWith('/v1/admin/quotas/backtest')) {
        return Promise.resolve({
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          limitCanonical: '250000000000',
          hasHistory: false,
          observationCount: 0,
          firstObservationDate: null,
          lastObservationDate: null,
          windowBuckets: 0,
          peak: null,
          average: null,
          daysExceedingLimit: 0,
          windowsExceedingLimit: 0,
          pricedCount: 0,
          unpricedCount: 0,
          pricedCoveragePct: null,
          note: 'Empty history',
        });
      }
      return Promise.resolve({});
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <AdminQuotasPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    const aiRow = await screen.findByText('AI Spend');
    fireEvent.click(aiRow);

    const checkBtn = await screen.findByRole('button', { name: /Check history/i });
    fireEvent.click(checkBtn);

    expect(await screen.findByText(/distinct from \$0 observed spend/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Grant \+25% boost/i })).toBeTruthy();
  });
});

describe('AccountQuotasPage', () => {
  afterEach(() => {
    _setAuthClientForTesting(null);
  });

  it('shows own numeric bars and redacted qualitative parentHealth badge', async () => {
    const fetch = vi.fn().mockResolvedValueOnce({
      items: [
        {
          scopeType: 'user',
          scopeId: 'user-1',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          effectiveLimit: '15000000000',
          settled: '6000000000',
          held: '1500000000',
          available: '7500000000',
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 50,
          resetsAt: '2027-01-02T00:00:00.000Z',
        },
      ],
      parentHealth: 'approaching',
      evaluatedAtMs: Date.now(),
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <AccountQuotasPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('AI Spend')).toBeTruthy();
    expect(within(screen.getByTestId('parent-health-banner')).getByText('Approaching limit')).toBeTruthy();
    expect(screen.getByText('$6')).toBeTruthy();
    expect(screen.getByText(/\$1\.50/)).toBeTruthy();
    expect(screen.getByText(/\$7\.50/)).toBeTruthy();
  });
});
