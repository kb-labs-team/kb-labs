/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { UIErrorState } from './UIErrorState';

describe('UIErrorState', () => {
  it('renders structured ADR-0049 fields and actions in panel layout', () => {
    const onRetry = vi.fn();
    render(
      <UIErrorState
        layout="panel"
        title="Unable to load package"
        description="The requested resource was not found."
        hint="Check the project folder."
        code="KB_RUNTIME_RESOURCE_NOT_FOUND"
        correlationId="req-42"
        showRetry
        retryText="Retry"
        onRetry={onRetry}
        secondaryAction={<button type="button">Import ZIP</button>}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Unable to load package');
    expect(alert.textContent).toContain('The requested resource was not found.');
    expect(alert.textContent).toContain('Check the project folder.');
    expect(alert.textContent).toContain('Code: KB_RUNTIME_RESOURCE_NOT_FOUND');
    expect(alert.textContent).toContain('Correlation ID: req-42');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Import ZIP' })).toBeTruthy();
  });
});
