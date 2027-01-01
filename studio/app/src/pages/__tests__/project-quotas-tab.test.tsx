/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ProjectQuotasTab } from '../project-quotas-tab.js';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import type { AuthHttpClient } from '../../auth/http-client.js';
import type { ProjectQuotasResponseDto } from '../../modules/admin/quotas-api.js';

function makeAuth(permissions: string[] = ['quotas:read', 'quotas:write']): AuthState {
  return {
    status: 'authenticated',
    user: {
      userId: 'proj-admin-1',
      email: 'admin@kblabs.dev',
      tenantId: 'tenant-a',
    },
    permissions: new Set(permissions),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

function makeProjectQuotas(overrides: Partial<ProjectQuotasResponseDto> = {}): ProjectQuotasResponseDto {
  return {
    projectId: 'prj-a',
    ceiling: [
      {
        policyId: 'pol-ceil',
        installationId: 'inst-1',
        tenantId: 'tenant-a',
        projectId: 'prj-a',
        scopeType: 'project',
        scopeId: 'prj-a',
        scopeKey: 'prj:prj-a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: '100000000000',
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
        revision: 2,
      },
    ],
    subLimits: [
      {
        policyId: 'pol-sub-1',
        installationId: 'inst-1',
        tenantId: 'tenant-a',
        projectId: 'prj-a',
        scopeType: 'user',
        scopeId: 'usr-alice',
        scopeKey: 'prj:prj-a|usr:usr-alice',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'warn',
        limitCanonical: '15000000000',
        thresholdsPct: [80, 100],
        unpricedModelPolicy: 'deny',
        revision: 2,
      },
    ],
    balances: [
      {
        policyId: 'pol-ceil',
        scopeType: 'project',
        scopeId: 'prj-a',
        scopeKey: 'prj:prj-a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        windowBucketKey: '2027-01',
        resetGeneration: 0,
        mode: 'hard',
        effectiveLimitNano: '100000000000',
        settledNano: '40000000000',
        heldNano: '10000000000',
        availableNano: '50000000000',
        providerMismatchDebtNano: '0',
        policyOverageNano: '0',
        unpricedCalls: 0,
        percentUsed: 50,
        health: 'healthy',
        resetsAt: '2027-02-01T00:00:00.000Z',
      },
      {
        policyId: 'pol-sub-1',
        scopeType: 'user',
        scopeId: 'usr-alice',
        scopeKey: 'prj:prj-a|usr:usr-alice',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        windowBucketKey: '2027-01-15',
        resetGeneration: 0,
        mode: 'warn',
        effectiveLimitNano: '15000000000',
        settledNano: '12000000000',
        heldNano: '0',
        availableNano: '3000000000',
        providerMismatchDebtNano: '0',
        policyOverageNano: '0',
        unpricedCalls: 0,
        percentUsed: 80,
        health: 'approaching',
        resetsAt: '2027-01-16T00:00:00.000Z',
      },
    ],
    pendingBoostRequests: [
      {
        requestId: 'req-1',
        installationId: 'inst-1',
        tenantId: 'tenant-a',
        projectId: 'prj-a',
        policyId: 'pol-sub-1',
        scopeType: 'user',
        scopeId: 'usr-alice',
        scopeKey: 'prj:prj-a|usr:usr-alice',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedDeltaCanonical: '5000000000',
        reason: 'Release verification burst',
        requestedBy: 'usr-alice',
        status: 'pending',
        revision: 1,
      },
    ],
    boostRequests: [],
    volatileKvWarning: false,
    ...overrides,
  };
}

describe('ProjectQuotasTab', () => {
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

  it('renders ceiling, sub-limits, volatile KV warning, and approves or declines boost requests', async () => {
    const fetch = vi.fn().mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj-a/quotas' && !init?.method) {
        return Promise.resolve(makeProjectQuotas({ volatileKvWarning: true }));
      }
      if (path === '/v1/projects/prj-a/quotas/boost-requests/req-1/approve') {
        return Promise.resolve({ ok: true });
      }
      if (path === '/v1/projects/prj-a/quotas/boost-requests/req-1/decline') {
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({});
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <ProjectQuotasTab projectId="prj-a" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('Project ceiling')).toBeTruthy();
    expect(screen.getByText(/volatile memory mode/i)).toBeTruthy();
    expect(screen.getByText(/Release verification burst/)).toBeTruthy();
    expect(screen.getAllByText(/usr-alice/).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: /Approve/i }));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/v1/projects/prj-a/quotas/boost-requests/req-1/approve',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(await screen.findByText('Boost request approved.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Decline/i }));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/v1/projects/prj-a/quotas/boost-requests/req-1/decline',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(await screen.findByText('Boost request declined.')).toBeTruthy();
  });

  it('renders empty states and hides write actions when user lacks quotas:write', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(
      makeProjectQuotas({
        ceiling: [],
        subLimits: [],
        balances: [],
        pendingBoostRequests: [makeProjectQuotas().pendingBoostRequests[0]!],
      }),
    );
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth(['quotas:read'])}>
        <MemoryRouter>
          <ProjectQuotasTab projectId="prj-a" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('No project-specific ceiling')).toBeTruthy();
    expect(screen.getByText('No project sub-limits')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add sub-limit/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Decline/i })).toBeNull();
  });

  it('shows error state and recovers on retry', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('Project quota load failed'))
      .mockResolvedValueOnce(makeProjectQuotas());
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <ProjectQuotasTab projectId="prj-a" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('Project quota load failed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(await screen.findByText('Project ceiling')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('validates and creates a new sub-limit via drawer', async () => {
    const fetch = vi.fn().mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj-a/quotas' && !init?.method) {
        return Promise.resolve(makeProjectQuotas({ subLimits: [], pendingBoostRequests: [] }));
      }
      if (path === '/v1/projects/prj-a/quotas' && init?.method === 'POST') {
        return Promise.resolve({ policy: makeProjectQuotas().subLimits[0] });
      }
      return Promise.resolve({});
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <ProjectQuotasTab projectId="prj-a" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Add sub-limit/i }));
    const dialog = await screen.findByRole('dialog');

    // Empty target ID shows validation error
    fireEvent.click(within(dialog).getByRole('button', { name: /Save limit/i }));
    expect(await within(dialog).findByText('Enter a member, automation, or app ID.')).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText(/Target ID/i), { target: { value: 'usr-bob' } });
    fireEvent.change(within(dialog).getByLabelText(/Limit \(USD\)/i), { target: { value: '25' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Save limit/i }));

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/v1/projects/prj-a/quotas',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            scopeType: 'user',
            scopeId: 'usr-bob',
            projectId: 'prj-a',
            resource: 'llm',
            metric: 'ai.cost_nano_usd',
            window: 'day',
            mode: 'hard',
            limitUsd: '25',
          }),
        }),
      );
    });
    expect(await screen.findByText('Project sub-limit created.')).toBeTruthy();
  });

  it('opens storage cleanup modal and deletes selected prefixes when permitted', async () => {
    const fetch = vi.fn().mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj-a/quotas' && !init?.method) {
        return Promise.resolve(makeProjectQuotas({ pendingBoostRequests: [] }));
      }
      if (path === '/v1/projects/prj-a/quotas/storage-breakdown') {
        return Promise.resolve({
          projectId: 'prj-a',
          providerConfigured: true,
          canDeletePrefixes: true,
          totalBytes: '3221225472',
          prefixes: [
            { prefix: 'runs/', objectCount: 10, bytes: '2147483648' },
            { prefix: 'cache/', objectCount: 4, bytes: '1073741824' },
          ],
        });
      }
      if (path === '/v1/projects/prj-a/quotas/storage-prefixes' && init?.method === 'DELETE') {
        return Promise.resolve({
          projectId: 'prj-a',
          deletedPrefixes: ['runs/'],
          reclaimedBytes: '2147483648',
          providerConfigured: true,
        });
      }
      return Promise.resolve({});
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <ProjectQuotasTab projectId="prj-a" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Manage files/i }));
    expect(await screen.findByText('runs/')).toBeTruthy();
    expect(screen.getByText('Total tracked storage: 3 GiB')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('runs/'));
    fireEvent.click(screen.getByRole('button', { name: /Delete selected prefixes/i }));

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/v1/projects/prj-a/quotas/storage-prefixes',
        expect.objectContaining({
          method: 'DELETE',
          body: JSON.stringify({ prefixes: ['runs/'] }),
        }),
      );
    });
    expect(await screen.findByText('Storage cleanup completed (2 GiB reclaimed).')).toBeTruthy();
  });
});
