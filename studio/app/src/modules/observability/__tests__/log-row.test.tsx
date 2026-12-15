// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LogRow } from '../components/LogRow';

describe('LogRow', () => {
  // case: S-270.7
  it('expands and collapses log details with the keyboard', async () => {
    render(<LogRow log={{ time: '2026-01-01T00:00:00Z', level: 'error', msg: 'Failed request' }} />);
    const user = userEvent.setup();
    const row = screen.getByRole('button', { name: /Failed request/ });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/"msg": "Failed request"/)).toBeTruthy();
    await user.keyboard('{Enter}');
    expect(row.getAttribute('aria-expanded')).toBe('false');
  });
});
