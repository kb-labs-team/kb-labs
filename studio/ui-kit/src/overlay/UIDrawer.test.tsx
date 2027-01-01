import type * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MEDIA_QUERIES } from '@kb-labs/studio-ui-core';
import { UIDrawer } from './UIDrawer';

const originalMatchMedia = window.matchMedia;

function mockMediaQuery(queryToMatch: string, matches: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === queryToMatch ? matches : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as typeof window.matchMedia;
}

describe('UIDrawer accessibility labeling', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  // case: S-364.12
  it('uses explicit aria-label instead of auto-generated aria-labelledby for ReactNode title', () => {
    render(
      <UIDrawer
        open
        aria-label="Inspector"
        title={
          <div role="tablist">
            <button type="button" role="tab">Changes</button>
            <button type="button" role="tab">Plan</button>
            <button type="button" role="tab">Runs</button>
            <button type="button" role="tab">Context</button>
          </div>
        }
      >
        Inspector body
      </UIDrawer>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Inspector' });
    expect(dialog.hasAttribute('aria-labelledby')).toBe(false);
    expect(dialog.getAttribute('aria-label')).toBe('Inspector');
  });

  // case: S-364.12
  it('uses explicit aria-label on mobileBottomSheet with snapPoints', () => {
    mockMediaQuery(MEDIA_QUERIES.mobile, true);

    render(
      <UIDrawer
        open
        mobileBottomSheet
        snapPoints={[0.62, 0.92]}
        aria-label="Inspector"
        title={
          <div role="tablist">
            <button type="button" role="tab">Changes</button>
            <button type="button" role="tab">Plan</button>
            <button type="button" role="tab">Runs</button>
            <button type="button" role="tab">Context</button>
          </div>
        }
      >
        Inspector sheet body
      </UIDrawer>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Inspector' });
    expect(dialog.hasAttribute('aria-labelledby')).toBe(false);
    expect(dialog.getAttribute('aria-label')).toBe('Inspector');
  });

  it('keeps auto-generated aria-labelledby when title is provided without aria-label', () => {
    render(
      <UIDrawer open title="Gateway details">
        Gateway body
      </UIDrawer>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Gateway details' });
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe('Gateway details');
  });

  it('preserves explicit aria-labelledby even when aria-label is also provided', () => {
    render(
      <UIDrawer
        open
        aria-label="Inspector"
        aria-labelledby="custom-heading"
        title={<span id="custom-heading">Custom Inspector Heading</span>}
      >
        Body
      </UIDrawer>,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-labelledby')).toBe('custom-heading');
    expect(dialog.getAttribute('aria-label')).toBe('Inspector');
  });

  it('runs caller-supplied drawerRender while stripping auto-generated aria-labelledby', () => {
    const drawerRender = vi.fn((node: React.ReactNode) => (
      <div data-testid="custom-drawer-wrapper">{node}</div>
    ));

    render(
      <UIDrawer
        open
        aria-label="Inspector"
        title="Sheet tabs"
        drawerRender={drawerRender}
      >
        Wrapped body
      </UIDrawer>,
    );

    expect(drawerRender).toHaveBeenCalled();
    expect(screen.getByTestId('custom-drawer-wrapper')).toBeInTheDocument();
    const dialog = screen.getByRole('dialog', { name: 'Inspector' });
    expect(dialog.hasAttribute('aria-labelledby')).toBe(false);
    expect(screen.getByTestId('custom-drawer-wrapper').contains(dialog)).toBe(true);
  });
});
