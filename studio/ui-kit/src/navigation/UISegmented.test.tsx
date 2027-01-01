import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UISegmented } from './UISegmented';

describe('UISegmented', () => {
  it('uses an inline-flex wrapper by default and a full-width flex wrapper when block is set', () => {
    const { container, rerender } = render(
      <UISegmented options={['List', 'Tree']} value="List" />,
    );
    const defaultWrapper = container.firstElementChild as HTMLElement;
    expect(defaultWrapper.style.display).toBe('inline-flex');
    expect(defaultWrapper.style.width).toBe('');

    rerender(
      <UISegmented block size="sm" aria-label="Mode" options={['Create new', 'Connect existing']} value="Create new" />,
    );
    const blockWrapper = container.firstElementChild as HTMLElement;
    const segmented = container.querySelector('.ant-segmented') as HTMLElement;
    expect(blockWrapper.style.display).toBe('flex');
    expect(blockWrapper.style.width).toBe('100%');
    expect(segmented.style.width).toBe('100%');
    expect(segmented.classList.contains('ant-segmented-sm')).toBe(true);
    expect(screen.getByRole('radiogroup', { name: 'Mode' })).toBeTruthy();
  });
});
