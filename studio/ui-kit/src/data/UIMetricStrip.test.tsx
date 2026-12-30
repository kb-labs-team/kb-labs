import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { UIMetricStrip } from './UIMetricStrip';

describe('UIMetricStrip', () => {
  it('renders formatted numeric and string metrics with labels', () => {
    render(
      <UIMetricStrip
        metrics={[
          { label: 'requests', value: 1234 },
          { label: 'errors', value: 3, tone: 'error' },
          { label: 'uptime', value: '99.9%', tone: 'success' },
        ]}
      />,
    );

    expect(screen.getByText('requests')).toBeInTheDocument();
    expect(screen.getByText('errors')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('99.9%')).toBeInTheDocument();
  });

  it('does not render vertical divider elements that could dangle when wrapping', () => {
    const { container } = render(
      <UIMetricStrip
        metrics={[
          { label: 'requests', value: 1234 },
          { label: 'errors', value: 3, tone: 'error' },
          { label: 'uptime', value: '99.9%', tone: 'success' },
        ]}
      />,
    );

    expect(container.querySelector('[class*="divider"]')).toBeNull();
  });

  it('renders optional sublabels and sets data-cols to match metric count', () => {
    const { container } = render(
      <UIMetricStrip
        metrics={[
          { label: 'Pool status', value: 'Ready', sublabel: 'worker-pool' },
          { label: 'Hit rate', value: '33.4%', sublabel: 'Misses: 66.6%' },
          { label: 'Latency', value: '97 ms', sublabel: 'P95: 140 ms' },
        ]}
      />,
    );

    expect(screen.getByText('worker-pool')).toBeInTheDocument();
    expect(screen.getByText('Misses: 66.6%')).toBeInTheDocument();
    expect(screen.getByText('P95: 140 ms')).toBeInTheDocument();
    expect(container.querySelector('[data-cols="3"]')).not.toBeNull();
  });
});
