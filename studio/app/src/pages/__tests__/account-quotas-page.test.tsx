/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AccountQuotasPage } from '../account-quotas-page.js';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import type { AuthHttpClient } from '../../auth/http-client.js';

function makeAuth(): AuthState {
  return {
    status: 'authenticated',
    user: {
      userId: 'user-1',
      email: 'dev@kblabs.dev',
      tenantId: 'tenant-a',
    },
    permissions: new Set(['quotas:read']),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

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
        {
          scopeType: 'user',
          scopeId: 'user-1',
          resource: 'storage',
          metric: 'storage.stored_bytes',
          window: 'gauge',
          mode: 'warn',
          effectiveLimit: String(10n * 1024n ** 3n),
          settled: String(9n * 1024n ** 3n),
          held: '0',
          available: String(1n * 1024n ** 3n),
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 90,
          resetsAt: 'never',
        },
      ],
      parentHealth: 'approaching',
      volatileKvWarning: true,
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
    expect(screen.getByText('Object Storage')).toBeTruthy();
    expect(screen.getByText('Hard')).toBeTruthy();
    expect(screen.getByText('Warn')).toBeTruthy();
    expect(screen.getByText(/volatile memory mode/i)).toBeTruthy();
    expect(within(screen.getByTestId('parent-health-banner')).getByText('Approaching limit')).toBeTruthy();
    expect(screen.getByText('$6')).toBeTruthy();
    expect(screen.getByText(/\$1\.50/)).toBeTruthy();
    expect(screen.getByText(/\$7\.50/)).toBeTruthy();
    expect(screen.getByText('no reset')).toBeTruthy();
  });

  it('renders empty state with exhausted parentHealth label', async () => {
    const fetch = vi.fn().mockResolvedValueOnce({
      items: [],
      parentHealth: 'exhausted',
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

    expect(await screen.findByText('No personal limits assigned')).toBeTruthy();
    expect(within(screen.getByTestId('parent-health-banner')).getByText('Exhausted')).toBeTruthy();
  });

  it('shows error state and recovers on retry', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('Account quota service unreachable'))
      .mockResolvedValueOnce({
        items: [],
        parentHealth: 'healthy',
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

    expect(await screen.findByText('Account quota service unreachable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(await screen.findByText('No personal limits assigned')).toBeTruthy();
    expect(within(screen.getByTestId('parent-health-banner')).getByText('Healthy')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
