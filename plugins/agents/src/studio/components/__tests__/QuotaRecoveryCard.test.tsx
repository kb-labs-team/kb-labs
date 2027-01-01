// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuotaRecoveryCard } from '../QuotaRecoveryCard.js';
import { extractQuotaExceededInfo } from '../../quota-display.js';
import type { Turn } from '../../../contracts/index.js';
import { createRealLocaleTranslator } from './quota-i18n-test-helper.js';

const testState = vi.hoisted(() => ({
  locale: 'en-US',
  mutateSpy: vi.fn<(method: string, url: string, input: unknown) => Promise<unknown>>(),
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  return {
    ...actual,
    usePluginI18n: () => ({
      locale: testState.locale,
      t: createRealLocaleTranslator(testState.locale),
    }),
    useData: () => ({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      isFetching: false,
      refetch: async () => ({ data: undefined }),
    }),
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
  };
});

beforeEach(() => {
  testState.locale = 'en-US';
  testState.mutateSpy.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
});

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

describe('QuotaRecoveryCard', () => {
  it('shows numeric Settled · Reserved · Available for caller own cap', () => {
    const turn = makeQuotaTurn({
      scopeType: 'user',
      effectiveLimit: '10000000000',
      settled: '9250000000',
      held: '750000000',
      available: '0',
      parentHealth: 'healthy',
      resumable: true,
    });
    const info = extractQuotaExceededInfo(turn)!;
    expect(info.isAncestorBottleneck).toBe(false);

    render(<QuotaRecoveryCard projectId="proj-1" info={info} onResume={vi.fn()} />);
    const card = screen.getByRole('alert');
    expect(card).toHaveTextContent('Personal quota reached · AI budget');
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
      effectiveLimit: '9999000000000',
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
    expect(card).toHaveTextContent('Project/Org limit reached · AI budget');
    expect(card).toHaveTextContent('Pool health: Exhausted');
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
    fireEvent.click(boostBtn);

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Boost requested — pending review (tracked in Activity)');
    });

    expect(testState.mutateSpy).toHaveBeenCalledTimes(1);
    expect(testState.mutateSpy).toHaveBeenCalledWith(
      'POST',
      '/api/v1/projects/proj-1/quotas/boost-requests',
      expect.objectContaining({
        policyId: 'pol-1',
        reason: 'Temporary quota boost requested from Agent Chat (AI budget)',
      }),
    );
    expect(screen.getByRole('button', { name: 'Pending review' })).toBeDisabled();
    expect(onQuotaRefresh).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('shows coalesced pending copy and handles non-Error boost failures', async () => {
    testState.mutateSpy.mockRejectedValueOnce('network down');
    const info = extractQuotaExceededInfo(
      makeQuotaTurn({ scopeType: 'user', settled: '100', available: '0' }),
    )!;

    render(<QuotaRecoveryCard projectId="proj-1" info={info} />);
    fireEvent.click(screen.getByRole('button', { name: 'Request temporary boost' }));

    await waitFor(() => {
      expect(screen.getByText('Could not request a temporary boost')).toBeInTheDocument();
    });

    testState.mutateSpy.mockResolvedValueOnce({
      request: { requestId: 'req-2', policyId: 'pol-2', status: 'pending', coalescedCount: 2 },
      coalesced: true,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Request temporary boost' }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        'Boost requested — pending review (merged with existing request in Activity)',
      );
    });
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
    expect(screen.getByRole('button', { name: 'Manage files / Free space' })).toBeInTheDocument();
  });

  it('renders localized Russian copy and sends Russian boostReason from ru.json', async () => {
    testState.locale = 'ru-RU';
    testState.mutateSpy.mockResolvedValue({
      request: { requestId: 'req-ru', policyId: 'pol-ru', status: 'pending', coalescedCount: 1 },
      coalesced: false,
    });
    const info = extractQuotaExceededInfo(
      makeQuotaTurn({
        scopeType: 'tenant',
        parentHealth: 'exhausted',
        resumable: true,
        includeDetailsPolicyId: 'pol-ru',
      }),
    )!;

    render(<QuotaRecoveryCard projectId="proj-1" info={info} onResume={vi.fn()} />);
    const card = screen.getByRole('alert');
    expect(card).toHaveTextContent('Лимит проекта/организации исчерпан · Бюджет ИИ');
    expect(card).toHaveTextContent('Состояние пула: исчерпан');

    fireEvent.click(screen.getByRole('button', { name: 'Запросить временное увеличение' }));
    await waitFor(() => {
      expect(testState.mutateSpy).toHaveBeenCalledWith(
        'POST',
        '/api/v1/projects/proj-1/quotas/boost-requests',
        expect.objectContaining({
          reason: 'Запрос временного увеличения лимита из чата агента (Бюджет ИИ)',
        }),
      );
      expect(screen.getByRole('status')).toHaveTextContent(
        'Запрос на увеличение отправлен — ожидает проверки (Activity)',
      );
    });
  });
});
