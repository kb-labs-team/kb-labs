/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIStatusMark } from './UIStatusMark';

describe('UIStatusMark', () => {
  it('renders label alongside indicator dot', () => {
    render(<UIStatusMark tone="success" label="healthy" />);
    expect(screen.getByText('healthy')).toBeTruthy();
  });

  it('supports dot-only mode with accessible label', () => {
    render(<UIStatusMark tone="error" ariaLabel="Validation failed" />);
    expect(screen.getByRole('img', { name: 'Validation failed' })).toBeTruthy();
  });
});
