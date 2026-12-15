import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UICard } from './UICard';
import styles from './UICard.module.css';

describe('UICard', () => {
  // case: S-120.13
  it('renders a flat surface with a title, subtitle and action', () => {
    const { container } = render(<UICard hoverable title="Gateway" subtitle="Process resources" extra={<button>Details</button>} footer="Updated now">Healthy</UICard>);
    expect(container.querySelector('.ant-card')).toHaveClass(styles.card!);
    expect(screen.getByText('Gateway')).toHaveClass(styles.title!);
    expect(screen.getByText('Process resources')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Details' })).toBeInTheDocument();
    expect(screen.getByText('Updated now')).toHaveClass(styles.footer!);
    expect(screen.getByText('Healthy')).toBeInTheDocument();
  });

  // case: S-120.13
  it('retains loading and size variants', () => {
    const { container, rerender } = render(<UICard size="small" loading title="Gateway">Healthy</UICard>);
    expect(container.querySelector('.ant-card')).toHaveClass(styles.sizeSm!);
    expect(container.querySelector('.ant-card-loading')).toBeInTheDocument();
    rerender(<UICard size="large" title="Gateway">Healthy</UICard>);
    expect(container.querySelector('.ant-card')).toHaveClass(styles.sizeLg!);
    expect(screen.getByText('Healthy')).toBeInTheDocument();
  });
});
