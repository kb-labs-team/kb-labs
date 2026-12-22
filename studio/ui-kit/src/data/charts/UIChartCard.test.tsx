// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { UIChartCard } from './UIChartCard';

describe('UIChartCard', () => {
  it('renders empty state when empty is true', () => {
    render(
      <UIChartCard title="Requests" empty emptyTitle="No traffic" emptyDescription="Try a wider range.">
        <div>chart</div>
      </UIChartCard>,
    );
    expect(screen.getByText('Requests')).toBeDefined();
    expect(screen.getByText('No traffic')).toBeDefined();
    expect(screen.queryByText('chart')).toBeNull();
  });

  it('switches range via segmented control and renders footer', () => {
    const onRangeChange = vi.fn();
    render(
      <UIChartCard
        title="Latency"
        range="1h"
        rangeOptions={[{ label: '1h', value: '1h' }, { label: '24h', value: '24h' }]}
        onRangeChange={onRangeChange}
        footer="p95 latency"
      >
        <div>chart-body</div>
      </UIChartCard>,
    );
    expect(screen.getByText('chart-body')).toBeDefined();
    expect(screen.getByText('p95 latency')).toBeDefined();
    fireEvent.click(screen.getByText('24h'));
    expect(onRangeChange).toHaveBeenCalledWith('24h');
  });
});
