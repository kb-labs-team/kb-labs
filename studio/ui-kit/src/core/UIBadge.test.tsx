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

  it('applies tabular-nums by default and lets caller style override it', () => {
    const { container, rerender } = render(<UIBadge variant="success">Healthy</UIBadge>);
    expect(container.querySelector('.ant-badge')).toHaveStyle({ fontVariantNumeric: 'tabular-nums' });

    rerender(<UIBadge variant="success" style={{ fontVariantNumeric: 'normal' }}>Healthy</UIBadge>);
    expect(container.querySelector('.ant-badge')).toHaveStyle({ fontVariantNumeric: 'normal' });
  });
});
