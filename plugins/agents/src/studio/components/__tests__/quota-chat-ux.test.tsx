// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallerQuotaStatus } from '@kb-labs/sdk';
import { QuotaComposerPill } from '../QuotaComposerPill.js';
import { QuotaRecoveryCard } from '../QuotaRecoveryCard.js';
import { StorageCleanupDrawer } from '../StorageCleanupDrawer.js';
import { ConversationView } from '../ConversationView.js';
import { applyRunCompleted, createInitialState, setTurn } from '../../turn-reducer.js';
import { extractQuotaExceededInfo } from '../../quota-display.js';
import type { Turn } from '../../../contracts/index.js';
import { createRealLocaleTranslator } from './quota-i18n-test-helper.js';

const testState = vi.hoisted(() => ({
  locale: 'en-US',
  dataByUrl: new Map<string, { data?: unknown; isLoading?: boolean; isError?: boolean; error?: unknown }>(),
  refetchSpy: vi.fn<(url: string) => Promise<void>>(),
  mutateSpy: vi.fn<(method: string, url: string, input: unknown) => Promise<unknown>>(),
  confirmOptions: null as null | { onOk?: () => Promise<void> | void; title?: React.ReactNode },
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  return {
    ...actual,
    usePluginI18n: () => ({
      locale: testState.locale,
      t: createRealLocaleTranslator(testState.locale),
    }),
    useData: (url: string, options?: { enabled?: boolean }) => {
      if (!url || options?.enabled === false) {
        return {
          data: undefined,
          isLoading: false,
          isError: false,
          error: null,
          isFetching: false,
          refetch: async () => ({ data: undefined }),
        };
      }
      const entry = testState.dataByUrl.get(url);
      return {
        data: entry?.data,
        isLoading: entry?.isLoading ?? false,
        isError: entry?.isError ?? false,
        error: entry?.error ?? null,
        isFetching: false,
        refetch: async () => {
          await testState.refetchSpy(url);
          return { data: entry?.data };
        },
      };
    },
    useMutateData: (url: string, method = 'POST') => ({
      isLoading: false,
      isError: false,
      error: null,
      data: undefined,
      mutate: (input: unknown) => {
        void testState.mutateSpy(method, url, input);
      },
      mutateAsync: (input: unknown) => testState.mutateSpy(method, url, input),
    }),
    UIModalConfirm: (options: { onOk?: () => Promise<void> | void; title?: React.ReactNode }) => {
      testState.confirmOptions = options;
      return { destroy: vi.fn(), update: vi.fn() };
    },
  };
});

beforeEach(() => {
  testState.locale = 'en-US';
  testState.dataByUrl.clear();
  testState.refetchSpy.mockReset().mockResolvedValue(undefined);
  testState.mutateSpy.mockReset().mockResolvedValue({ ok: true });
  testState.confirmOptions = null;
});

afterEach(() => {
  cleanup();
});

const baseStatus: CallerQuotaStatus = {
  parentHealth: 'healthy',
  evaluatedAtMs: Date.now(),
  items: [
    {
      scopeType: 'user',
      scopeId: 'usr-1',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      effectiveLimit: '10000000000', // $10.00
      settled: '5000000000', // $5.00
      held: '0',
      available: '5000000000', // $5.00
      providerMismatchDebt: '0',
      policyOverage: '0',
      percentUsed: 50,
      resetsAt: '2027-01-02T00:00:00.000Z',
    },
  ],
};

function makeQuotaTurn(overrides: {
  scopeType?: 'user' | 'tenant' | 'project';
  resource?: 'llm' | 'storage';
  metric?: 'ai.cost_nano_usd' | 'storage.stored_bytes';
  effectiveLimit?: string;
  settled?: string;
  held?: string;
  available?: string;
  parentHealth?: 'healthy' | 'approaching' | 'exhausted';
  resumable?: boolean;
  includeDetailsPolicyId?: string;
}): Turn {
  const details: Record<string, unknown> = {
    scopeType: overrides.scopeType ?? 'user',
    resource: overrides.resource ?? 'llm',
    metric: overrides.metric ?? 'ai.cost_nano_usd',
    window: 'day',
    resetsAt: '2027-01-02T00:00:00.000Z',
    parentHealth: overrides.parentHealth ?? 'healthy',
    retryable: false,
    recoveryActions: ['request_boost'],
  };
  if (overrides.effectiveLimit !== undefined) { details.effectiveLimit = overrides.effectiveLimit; }
  if (overrides.settled !== undefined) { details.settled = overrides.settled; }
  if (overrides.held !== undefined) { details.held = overrides.held; }
  if (overrides.available !== undefined) { details.available = overrides.available; }
  if (overrides.includeDetailsPolicyId) { details.policyId = overrides.includeDetailsPolicyId; }

  return {
    id: 'assistant-quota-1',
    type: 'assistant',
    sequence: 2,
    startedAt: '2027-01-01T10:00:00.000Z',
    completedAt: '2027-01-01T10:01:00.000Z',
    status: 'failed',
    error: {
      code: 'KB_QUOTA_EXCEEDED',
      message: 'Quota exceeded',
      details,
    },
    steps: [],
    metadata: {
      agentId: 'orchestrator',
      runId: 'run-q1',
      stopReasonCode: 'quota_exceeded',
      resumable: overrides.resumable ?? true,
      errorEnvelope: {
        code: 'KB_QUOTA_EXCEEDED',
        message: 'Quota exceeded',
        details,
      } as Turn['metadata']['errorEnvelope'],
    },
  };
}

describe('QuotaComposerPill', () => {
  it('renders nothing (null) when caller utilization < 80% and parentHealth is healthy', () => {
    const { container } = render(<QuotaComposerPill status={baseStatus} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when status is null or undefined', () => {
    const { container } = render(<QuotaComposerPill status={null} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders own numeric amber pill at 85% utilization with remaining allowance', () => {
    const status: CallerQuotaStatus = {
      ...baseStatus,
      items: [
        {
          ...baseStatus.items[0]!,
          settled: '8500000000',
          available: '1500000000', // $1.50
          percentUsed: 85,
        },
      ],
    };
    render(<QuotaComposerPill status={status} />);
    const pill = screen.getByRole('status');
    expect(pill).toHaveTextContent('$1.50 left');
    expect(pill).toHaveTextContent('85%');
  });

  it('renders redacted qualitative pill when only ancestor pool is approaching (zero USD figures)', () => {
    const status: CallerQuotaStatus = {
      ...baseStatus,
      parentHealth: 'approaching',
    };
    render(<QuotaComposerPill status={status} />);
    const pill = screen.getByRole('status');
    expect(pill).toHaveTextContent('Project/Org limit approaching');
    expect(pill.textContent).not.toMatch(/\$\d/);
  });

  it('renders natural Russian copy when locale is ru', () => {
    testState.locale = 'ru-RU';
    const status: CallerQuotaStatus = {
      ...baseStatus,
      parentHealth: 'approaching',
    };
    render(<QuotaComposerPill status={status} />);
    expect(screen.getByRole('status')).toHaveTextContent('Лимит проекта/организации приближается');
  });
});

describe('QuotaRecoveryCard', () => {
  it('shows numeric Settled · Reserved · Available for caller own cap', () => {
    const turn = makeQuotaTurn({
      scopeType: 'user',
      effectiveLimit: '10000000000', // $10.00
      settled: '9250000000', // $9.25
      held: '750000000', // $0.75
      available: '0', // $0.00
      parentHealth: 'healthy',
      resumable: true,
    });
    const info = extractQuotaExceededInfo(turn)!;
    expect(info.isAncestorBottleneck).toBe(false);

    render(<QuotaRecoveryCard projectId="proj-1" info={info} onResume={vi.fn()} />);
    const card = screen.getByRole('alert');
    expect(card).toHaveTextContent('Personal quota reached');
    expect(card).toHaveTextContent('Settled');
    expect(card).toHaveTextContent('$9.25');
    expect(card).toHaveTextContent('Reserved');
    expect(card).toHaveTextContent('$0.75');
    expect(card).toHaveTextContent('Available');
    expect(card).toHaveTextContent('$0.00');
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
  });

  it('redacts company USD figures for ancestor bottleneck even if present in payload', () => {
    const turn = makeQuotaTurn({
      scopeType: 'tenant',
      effectiveLimit: '9999000000000', // $9,999.00 - MUST NOT appear!
      settled: '9998000000000',
      held: '1000000000',
      available: '0',
      parentHealth: 'exhausted',
      resumable: true,
    });
    const info = extractQuotaExceededInfo(turn)!;
    expect(info.isAncestorBottleneck).toBe(true);

    render(<QuotaRecoveryCard projectId="proj-1" info={info} onResume={vi.fn()} />);
    const card = screen.getByRole('alert');
    expect(card).toHaveTextContent('Project/Org limit reached');
    expect(card).toHaveTextContent('exhausted');
    expect(card).toHaveTextContent('Resets at:');
    expect(card.textContent).not.toMatch(/\$\d/);
    expect(card.textContent).not.toContain('9,999');
    expect(card.textContent).not.toContain('9998');
  });

  it('submits boost request once, shows pending Activity notice, and disables button', async () => {
    testState.mutateSpy.mockResolvedValue({
      request: { requestId: 'req-1', policyId: 'pol-1', status: 'pending', coalescedCount: 1 },
      coalesced: false,
    });
    const onResume = vi.fn();
    const onQuotaRefresh = vi.fn();
    const turn = makeQuotaTurn({
      scopeType: 'tenant',
      parentHealth: 'exhausted',
      resumable: true,
      includeDetailsPolicyId: 'pol-1',
    });
    const info = extractQuotaExceededInfo(turn)!;

    render(
      <QuotaRecoveryCard
        projectId="proj-1"
        info={info}
        onResume={onResume}
        onQuotaRefresh={onQuotaRefresh}
      />,
    );

    const boostBtn = screen.getByRole('button', { name: 'Request temporary boost' });
    fireEvent.click(boostBtn);
    fireEvent.click(boostBtn); // coalesced client-side

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Boost requested — pending review');
      expect(screen.getByRole('status')).toHaveTextContent('Activity');
    });

    expect(testState.mutateSpy).toHaveBeenCalledTimes(1);
    expect(testState.mutateSpy).toHaveBeenCalledWith(
      'POST',
      '/api/v1/projects/proj-1/quotas/boost-requests',
      expect.objectContaining({ policyId: 'pol-1' }),
    );
    expect(screen.getByRole('button', { name: 'Pending review' })).toBeDisabled();
    expect(onQuotaRefresh).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('hides Resume button when resumable is false and shows Manage files only for storage hits', () => {
    const storageTurn = makeQuotaTurn({
      scopeType: 'user',
      resource: 'storage',
      metric: 'storage.stored_bytes',
      effectiveLimit: '104857600',
      settled: '104857600',
      held: '0',
      available: '0',
      resumable: false,
    });
    const info = extractQuotaExceededInfo(storageTurn)!;
    render(<QuotaRecoveryCard projectId="proj-1" info={info} onResume={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.getByRole('button', { name: /Manage files/i })).toBeInTheDocument();
  });

  it('renders QuotaRecoveryCard inside ConversationView instead of generic failure alert', () => {
    const turn = makeQuotaTurn({ scopeType: 'tenant', parentHealth: 'exhausted', resumable: true });
    render(<ConversationView turns={[turn]} projectId="proj-1" onResumeQuota={vi.fn()} />);
    expect(screen.getByText(/Project\/Org limit reached/i)).toBeInTheDocument();
    expect(screen.queryByText('Response failed')).toBeNull();
  });
});

describe('StorageCleanupDrawer', () => {
  const url = '/api/v1/projects/proj-1/quotas/storage-breakdown';

  it('allows selection, confirmation, and deletion when canDeletePrefixes is true', async () => {
    testState.dataByUrl.set(url, {
      data: {
        projectId: 'proj-1',
        totalBytes: '15728640', // 15 MB
        canDeletePrefixes: true,
        providerConfigured: true,
        prefixes: [
          { prefix: 'artifacts/old-runs/', objectCount: 12, bytes: '10485760' }, // 10 MB
          { prefix: 'cache/tmp/', objectCount: 4, bytes: '5242880' }, // 5 MB
        ],
      },
    });
    testState.mutateSpy.mockResolvedValue({
      projectId: 'proj-1',
      deletedPrefixes: ['artifacts/old-runs/'],
      reclaimedBytes: '10485760',
      providerConfigured: true,
    });
    const onCleaned = vi.fn();

    render(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} onCleaned={onCleaned} />);

    expect(screen.getByText('artifacts/old-runs/')).toBeInTheDocument();
    expect(screen.getByText('10 MB')).toBeInTheDocument();
    const deleteBtn = screen.getByRole('button', { name: 'Delete selected' });
    expect(deleteBtn).toBeDisabled();

    const checkbox = screen.getAllByRole('checkbox')[0]!;
    fireEvent.click(checkbox);
    expect(deleteBtn).not.toBeDisabled();

    fireEvent.click(deleteBtn);
    expect(testState.confirmOptions).not.toBeNull();
    await testState.confirmOptions!.onOk!();

    await waitFor(() => {
      expect(testState.mutateSpy).toHaveBeenCalledWith(
        'DELETE',
        '/api/v1/projects/proj-1/quotas/storage-prefixes',
        { prefixes: ['artifacts/old-runs/'] },
      );
      expect(testState.refetchSpy).toHaveBeenCalledWith(url);
      expect(onCleaned).toHaveBeenCalledTimes(1);
    });
  });

  it('renders read-only guidance with zero delete buttons for viewer (canDeletePrefixes: false)', () => {
    testState.dataByUrl.set(url, {
      data: {
        projectId: 'proj-1',
        totalBytes: '10485760',
        canDeletePrefixes: false,
        providerConfigured: true,
        prefixes: [{ prefix: 'artifacts/old-runs/', objectCount: 12, bytes: '10485760' }],
      },
    });

    render(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} />);

    expect(screen.getByText('Read-only view')).toBeInTheDocument();
    expect(screen.getByText(/projects:write/)).toBeInTheDocument();
    expect(screen.getByText('artifacts/old-runs/')).toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Delete/i })).toBeNull();
  });

  it('renders honest forbidden explanation on GET 403', () => {
    testState.dataByUrl.set(url, {
      isError: true,
      error: Object.assign(new Error('Forbidden'), { status: 403 }),
    });

    render(<StorageCleanupDrawer open projectId="proj-1" onClose={vi.fn()} />);

    expect(screen.getByText('Access denied')).toBeInTheDocument();
    expect(screen.getByText(/projects:read or quotas:read/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete/i })).toBeNull();
  });
});

describe('applyRunCompleted turn reducer helper', () => {
  it('merges stopReasonCode, errorEnvelope, and resumable onto embedded turn', () => {
    const turn = makeQuotaTurn({ scopeType: 'tenant', parentHealth: 'exhausted', resumable: true });
    const bareTurn: Turn = {
      ...turn,
      metadata: { agentId: 'orchestrator', runId: 'run-q1' },
    };
    const next = applyRunCompleted(createInitialState(), {
      runId: 'run-q1',
      seq: 5,
      turn: bareTurn,
      stopReasonCode: 'quota_exceeded',
      errorEnvelope: turn.metadata.errorEnvelope,
      resumable: true,
    });
    const stored = next.turnsById.get(bareTurn.id);
    expect(stored?.metadata.stopReasonCode).toBe('quota_exceeded');
    expect(stored?.metadata.errorEnvelope?.code).toBe('KB_QUOTA_EXCEEDED');
    expect(stored?.metadata.resumable).toBe(true);
    expect(next.lastSeq).toBe(5);
  });

  it('patches existing assistant turn when run:completed omits turn', () => {
    const initial: Turn = {
      id: 'assistant-1',
      type: 'assistant',
      sequence: 2,
      startedAt: '2027-01-01T10:00:00.000Z',
      completedAt: null,
      status: 'streaming',
      steps: [],
      metadata: { agentId: 'orchestrator', runId: 'run-42' },
    };
    const seeded = setTurn(createInitialState(), initial);
    const next = applyRunCompleted(seeded, {
      runId: 'run-42',
      seq: 9,
      stopReasonCode: 'quota_exceeded',
      resumable: true,
    });
    const stored = next.turnsById.get('assistant-1');
    expect(stored?.metadata.stopReasonCode).toBe('quota_exceeded');
    expect(stored?.metadata.resumable).toBe(true);
    expect(next.lastSeq).toBe(9);
  });
});
