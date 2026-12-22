import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { UIStatusBadge, resolveStatusPresentation } from './UIStatusBadge';

describe('UIStatusBadge', () => {
  it('maps canonical runtime statuses including reloading', () => {
    expect(resolveStatusPresentation('ready')).toEqual({ variant: 'success', label: 'Running' });
    expect(resolveStatusPresentation('reloading')).toEqual({ variant: 'warning', label: 'Reloading' });
    expect(resolveStatusPresentation('failed')).toEqual({ variant: 'error', label: 'Failed' });
    expect(resolveStatusPresentation('stopped')).toEqual({ variant: 'default', label: 'Stopped' });
    expect(resolveStatusPresentation('insufficient_data')).toEqual({ variant: 'warning', label: 'Warming up' });
  });

  it('never returns a blank label for unknown statuses', () => {
    expect(resolveStatusPresentation('draining_jobs')).toEqual({ variant: 'default', label: 'Draining jobs' });
    expect(resolveStatusPresentation(null)).toEqual({ variant: 'default', label: 'Unknown' });
    expect(resolveStatusPresentation('')).toEqual({ variant: 'default', label: 'Unknown' });
  });

  it('renders resolved label and supports overrides', () => {
    const { rerender } = render(<UIStatusBadge status="reloading" />);
    expect(screen.getByText('Reloading')).toBeInTheDocument();

    rerender(<UIStatusBadge status="ready" labels={{ ready: 'Online' }} />);
    expect(screen.getByText('Online')).toBeInTheDocument();
  });
});
