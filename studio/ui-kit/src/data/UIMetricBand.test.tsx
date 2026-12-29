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

  // case: S-468.5
  it('exposes data-cols so 4-metric bands reflow cleanly into a 2x2 tablet grid', () => {
    const { container } = render(
      <UIMetricBand
        items={[
          { key: 'verified', label: 'Verified', value: '36 / 55' },
          { key: 'blockers', label: 'Release blockers', value: '19', tone: 'error' },
          { key: 'outside', label: 'Outside release', value: '174' },
          { key: 'unmapped', label: 'Unmapped surfaces', value: '16', tone: 'warning' },
        ]}
      />,
    );
    expect(container.querySelector('dl')?.getAttribute('data-cols')).toBe('4');
  });
});
