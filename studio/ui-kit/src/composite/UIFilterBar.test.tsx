import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UIFilterBar } from './UIFilterBar';
import { UIActionOverflow } from './UIActionOverflow';

function stubMatchMedia(matches: boolean) {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })));
}

describe('UIFilterBar', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders secondary filters inline on desktop', () => {
    stubMatchMedia(false);
    render(
      <UIFilterBar
        search={<input aria-label="Search" />}
        secondary={<button type="button">Level filter</button>}
        meta="12 results"
      />,
    );
    expect(screen.getByRole('button', { name: 'Level filter' })).toBeInTheDocument();
    expect(screen.getByText('12 results')).toBeInTheDocument();
  });

  it('moves secondary filters into a mobile drawer with active count', () => {
    stubMatchMedia(true);
    render(
      <UIFilterBar
        search={<input aria-label="Search" />}
        secondary={<button type="button">Level filter</button>}
        activeFilterCount={2}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Level filter' })).not.toBeInTheDocument();
    const filtersButton = screen.getByRole('button', { name: 'Filters (2)' });
    expect(filtersButton).toHaveTextContent('Filters');
    const pill = filtersButton.querySelector('[aria-hidden="true"]');
    expect(pill).toHaveTextContent('2');
    expect(pill?.className).toContain('countPill');
    fireEvent.click(filtersButton);
    expect(screen.getByRole('button', { name: 'Level filter' })).toBeInTheDocument();
  });

  it('omits the active count pill on mobile when activeFilterCount is 0', () => {
    stubMatchMedia(true);
    render(
      <UIFilterBar
        search={<input aria-label="Search" />}
        secondary={<button type="button">Level filter</button>}
        activeFilterCount={0}
      />,
    );
    const filtersButton = screen.getByRole('button', { name: 'Filters' });
    expect(filtersButton.querySelector('[aria-hidden="true"]')).toBeNull();
  });

  it('renders desktop reset button when showDesktopReset and activeFilterCount > 0', () => {
    stubMatchMedia(false);
    const onReset = vi.fn();
    render(
      <UIFilterBar
        search={<input aria-label="Search" />}
        secondary={<button type="button">Level filter</button>}
        activeFilterCount={1}
        showDesktopReset
        onReset={onReset}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});

describe('UIActionOverflow', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders secondary actions inline on desktop', () => {
    stubMatchMedia(false);
    const onExport = vi.fn();
    render(
      <UIActionOverflow
        primary={<button type="button">Save</button>}
        items={[{ key: 'export', label: 'Export', onClick: onExport }]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Export' })).toBeInTheDocument();
  });

  it('collapses secondary actions into an overflow trigger on narrow screens', () => {
    stubMatchMedia(true);
    render(
      <UIActionOverflow
        primary={<button type="button">Save</button>}
        items={[{ key: 'export', label: 'Export', onClick: vi.fn() }]}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Export' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'More actions' })).toBeInTheDocument();
  });
});
