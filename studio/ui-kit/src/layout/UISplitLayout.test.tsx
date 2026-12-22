import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UISplitLayout } from './UISplitLayout';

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

describe('UISplitLayout', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders inline aside and content on desktop', () => {
    stubMatchMedia(false);
    render(
      <UISplitLayout sidebarTitle="Chats" sidebar={<div>Sidebar items</div>}>
        <div>Main panel</div>
      </UISplitLayout>,
    );
    expect(screen.getByRole('complementary', { name: 'Chats' })).toBeInTheDocument();
    expect(screen.getByText('Main panel')).toBeInTheDocument();
  });

  it('collapses sidebar into a drawer trigger on narrow viewports', () => {
    stubMatchMedia(true);
    render(
      <UISplitLayout sidebarTitle="Chats" triggerLabel="Open chats" sidebar={<div>Sidebar items</div>}>
        <div>Main panel</div>
      </UISplitLayout>,
    );
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open chats' }));
    expect(screen.getByText('Sidebar items')).toBeInTheDocument();
  });
});
