/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIMetricBand } from './UIMetricBand';

describe('UIMetricBand', () => {
  it('renders ordered labels, values, and attached units', () => {
    render(
      <UIMetricBand
        items={[
          { key: 'cpu', label: 'CPU Usage', value: '4.8', unit: '%' },
          { key: 'rss', label: 'RSS', value: '310.64 MB' },
          { key: 'lag', label: 'Event Loop Lag', value: 'Unavailable', tone: 'muted' },
        ]}
      />,
    );
    expect(screen.getByText('CPU Usage')).toBeTruthy();
    expect(screen.getByText('4.8')).toBeTruthy();
    expect(screen.getByText('%')).toBeTruthy();
    expect(screen.getByText('310.64 MB')).toBeTruthy();
    expect(screen.getByText('Unavailable')).toBeTruthy();
  });
});
