import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIBadge } from './UIBadge';

describe('UIBadge', () => {
  it.each([0, 1])('preserves the wrapped control with count %i', count => {
    render(<UIBadge variant="error" count={count}><button>Notifications</button></UIBadge>);
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeDefined();
  });

  it('keeps the wrapped control available alongside a count', () => {
    render(<UIBadge variant="error" count={3}><button>Notifications</button></UIBadge>);
    const button = screen.getByRole('button', { name: 'Notifications' });
    expect(button.parentElement?.textContent).toContain('3');
  });
});
