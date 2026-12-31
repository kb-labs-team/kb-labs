import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import {
  UISkeletonCards,
  UISkeletonDashboard,
  UISkeletonDetail,
  UISkeletonKeyValue,
  UISkeletonList,
  UISkeletonMetricBand,
  UISkeletonText,
} from './UISkeleton';

describe('UISkeletonText', () => {
  // Regression guard: `styles.skeletonText` used to resolve to undefined in
  // the published dist bundle (tsup/esbuild has no built-in CSS Modules
  // support), so the shimmer `@keyframes skeletonLoading` animation from
  // UISkeleton.module.css was dead code — no element ever carried the class
  // that references it. See
  // docs/adr/0040-real-css-modules-for-tsup-built-libraries.md.
  it('applies the CSS Modules class carrying the shimmer animation', () => {
    const { container } = render(<UISkeletonText />);
    const bar = container.querySelector('span > span');
    expect(bar).not.toBeNull();
    expect(bar!.className).toContain('skeletonText');
  });

  it('renders one bar per width when given an array of widths', () => {
    const { container } = render(<UISkeletonText width={['100%', '85%', '60%']} />);
    const bars = Array.from(container.querySelectorAll('span > span'));
    expect(bars).toHaveLength(3);
    for (const bar of bars) {
      expect(bar.className).toContain('skeletonText');
    }
  });
});

describe('content-shaped skeletons', () => {
  it('renders UISkeletonList sections and rows with status role and data-ui', () => {
    const { container, getByRole } = render(
      <UISkeletonList sections={3} rows={2} avatar="square" label="Loading adapters" />,
    );
    const status = getByRole('status');
    expect(status.getAttribute('data-ui')).toBe('skeleton');
    expect(status.textContent).toContain('Loading adapters');
    expect(container.querySelectorAll('[data-skeleton-section]')).toHaveLength(3);
    expect(container.querySelectorAll('[data-skeleton-row]')).toHaveLength(6);
  });

  it('renders UISkeletonKeyValue with expected row count and accessible label', () => {
    const { container, getByRole } = render(
      <UISkeletonKeyValue rows={4} label="Loading platform config" />,
    );
    const status = getByRole('status');
    expect(status.getAttribute('data-ui')).toBe('skeleton');
    expect(status.textContent).toContain('Loading platform config');
    expect(container.querySelectorAll('[data-skeleton-row]')).toHaveLength(4);
  });

  it('renders UISkeletonMetricBand with expected tile count', () => {
    const { container, getByRole } = render(
      <UISkeletonMetricBand count={3} label="Loading resources" />,
    );
    expect(getByRole('status').getAttribute('data-ui')).toBe('skeleton');
    expect(container.querySelectorAll('[data-skeleton-metric]')).toHaveLength(3);
  });

  it('renders UISkeletonCards with expected card count', () => {
    const { container, getByRole } = render(
      <UISkeletonCards count={6} columns={3} label="Loading packages" />,
    );
    expect(getByRole('status').getAttribute('data-ui')).toBe('skeleton');
    expect(container.querySelectorAll('[data-skeleton-card]')).toHaveLength(6);
  });

  it.each(['page', 'drawer', 'document', 'code'] as const)(
    'renders UISkeletonDetail variant %s',
    (variant) => {
      const { getByRole } = render(
        <UISkeletonDetail variant={variant} label={`Loading ${variant}`} />,
      );
      const status = getByRole('status');
      expect(status.getAttribute('data-ui')).toBe('skeleton');
      expect(status.textContent).toContain(`Loading ${variant}`);
    },
  );

  it('renders UISkeletonDashboard with a single status region', () => {
    const { getAllByRole, container } = render(
      <UISkeletonDashboard metrics={4} chart tableRows={5} label="Loading metrics" />,
    );
    expect(getAllByRole('status')).toHaveLength(1);
    expect(getAllByRole('status')[0]!.getAttribute('data-ui')).toBe('skeleton');
    expect(container.querySelectorAll('[data-skeleton-metric]')).toHaveLength(4);
  });
});
