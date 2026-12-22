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
});
