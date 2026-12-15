import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIMetricCard } from './UIMetricCard';
import cardStyles from '../core/UICard.module.css';

describe('UIMetricCard', () => {
  // case: S-120.13
  it('keeps metric labels compact and values aligned with the shared metric scale', () => {
    render(<UIMetricCard label="Request rate" value="1,234.50" unit="req/s" />);

    const label = screen.getByText('Request rate');
    const value = screen.getByText('1,234.50');
    expect(label).toHaveStyle({ fontSize: '0.75rem' });
    expect(value).toHaveStyle({ fontSize: '1.25rem', fontWeight: '500', fontVariantNumeric: 'tabular-nums' });
    expect(screen.getByText('req/s')).toBeInTheDocument();
    expect(value.closest('.ant-card')).toHaveClass(cardStyles.card!);
  });
});
