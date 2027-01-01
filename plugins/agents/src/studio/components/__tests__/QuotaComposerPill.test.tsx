// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallerQuotaStatus } from '@kb-labs/sdk';
import { QuotaComposerPill } from '../QuotaComposerPill.js';
import { createRealLocaleTranslator } from './quota-i18n-test-helper.js';

const testState = vi.hoisted(() => ({
  locale: 'en-US',
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  return {
    ...actual,
    usePluginI18n: () => ({
      locale: testState.locale,
      t: createRealLocaleTranslator(testState.locale),
    }),
  };
});

beforeEach(() => {
  testState.locale = 'en-US';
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
      effectiveLimit: '10000000000',
      settled: '5000000000',
      held: '0',
      available: '5000000000',
      providerMismatchDebt: '0',
      policyOverage: '0',
      percentUsed: 50,
      resetsAt: '2027-01-02T00:00:00.000Z',
    },
  ],
};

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
          available: '1500000000',
          percentUsed: 85,
        },
      ],
    };
    render(<QuotaComposerPill status={status} />);
    const pill = screen.getByRole('status');
    expect(pill).toHaveTextContent('AI budget: $1.50 left (85%)');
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

  it('renders redacted exhausted pill when ancestor pool is exhausted', () => {
    const status: CallerQuotaStatus = {
      ...baseStatus,
      parentHealth: 'exhausted',
    };
    render(<QuotaComposerPill status={status} />);
    const pill = screen.getByRole('status');
    expect(pill).toHaveTextContent('Project/Org limit reached');
    expect(pill.textContent).not.toMatch(/\$\d/);
  });

  it('renders Russian copy from ru.json for ancestor approaching and exhausted pools', () => {
    testState.locale = 'ru-RU';
    const approaching: CallerQuotaStatus = {
      ...baseStatus,
      parentHealth: 'approaching',
    };
    const { rerender } = render(<QuotaComposerPill status={approaching} />);
    expect(screen.getByRole('status')).toHaveTextContent('Лимит проекта/организации приближается');

    rerender(<QuotaComposerPill status={{ ...baseStatus, parentHealth: 'exhausted' }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Лимит проекта/организации исчерпан');
  });

  it('renders Russian resource label and byte units from ru.json for own approaching storage quota', () => {
    testState.locale = 'ru-RU';
    const status: CallerQuotaStatus = {
      ...baseStatus,
      items: [
        {
          ...baseStatus.items[0]!,
          resource: 'storage',
          metric: 'storage.stored_bytes',
          window: 'gauge',
          effectiveLimit: String(10 * 1024 * 1024),
          settled: String(9 * 1024 * 1024),
          available: String(1024 * 1024),
          percentUsed: 90,
        },
      ],
    };
    render(<QuotaComposerPill status={status} />);
    expect(screen.getByRole('status')).toHaveTextContent('Хранилище: осталось 1 МБ (90%)');
  });
});
