// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LimitsSummary } from '../LimitsSummary.js';

afterEach(() => {
  cleanup();
});

describe('LimitsSummary', () => {
  it('renders grouped windows with honest percentages and triggers refresh', () => {
    const onRefresh = vi.fn();
    render(
      <LimitsSummary
        title="Limits · Antigravity (AGY)"
        variant="card"
        onRefresh={onRefresh}
        limits={{
          schemaVersion: 1,
          snapshots: [
            {
              schemaVersion: 1,
              source: 'agy',
              scope: 'runner',
              enforcement: 'advisory',
              backendId: 'agy',
              modelGroup: 'gemini',
              status: 'ok',
              stale: true,
              windows: [
                { id: 'five-hour', metric: 'provider-capacity', period: 'unknown', balance: { kind: 'percentage', remainingPercent: 96 } },
                { id: 'weekly', metric: 'provider-capacity', period: 'unknown', balance: { kind: 'percentage', remainingPercent: 14 } },
              ],
            },
            {
              schemaVersion: 1,
              source: 'platform',
              scope: 'project',
              enforcement: 'enforced',
              status: 'ok',
              stale: false,
              windows: [
                { id: 'monthly', metric: 'tokens', period: 'fixed', balance: { kind: 'absolute', limit: 2000, remaining: 500 } },
              ],
            },
          ],
          effective: { state: 'available', bottlenecks: [] },
        }}
      />,
    );

    expect(screen.getByText('Limits · Antigravity (AGY)')).toBeInTheDocument();
    expect(screen.getByText('Stale')).toBeInTheDocument();
    expect(screen.getByText('Gemini')).toBeInTheDocument();
    expect(screen.getByText('96%')).toBeInTheDocument();
    expect(screen.getByText('14%')).toBeInTheDocument();
    expect(screen.getByText('Project')).toBeInTheDocument();
    expect(screen.getByText('500 / 2,000')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage limits' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('shows honest unsupported and not-checked notices without fake zeros', () => {
    const { rerender } = render(
      <LimitsSummary
        limits={{
          schemaVersion: 1,
          snapshots: [{
            schemaVersion: 1,
            source: 'codex',
            scope: 'runner',
            enforcement: 'advisory',
            backendId: 'codex',
            status: 'unsupported',
            stale: false,
            windows: [],
            code: 'limits_unsupported',
          }],
          effective: { state: 'unknown', bottlenecks: [] },
        }}
      />,
    );
    expect(screen.getByText('Provider does not report remaining quota.')).toBeInTheDocument();
    expect(screen.queryByText('0%')).toBeNull();

    rerender(
      <LimitsSummary
        limits={{
          schemaVersion: 1,
          snapshots: [{
            schemaVersion: 1,
            source: 'agy',
            scope: 'runner',
            enforcement: 'advisory',
            backendId: 'agy',
            status: 'unavailable',
            stale: false,
            windows: [],
            code: 'limits_not_checked',
          }],
          effective: { state: 'unknown', bottlenecks: [] },
        }}
      />,
    );
    expect(screen.getByText('Limits have not been checked yet.')).toBeInTheDocument();
  });

  it('shows a loading skeleton instead of unavailable copy while loading', () => {
    render(
      <LimitsSummary
        limits={null}
        isLoading
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.queryByText('Usage limits are temporarily unavailable.')).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  });
});
