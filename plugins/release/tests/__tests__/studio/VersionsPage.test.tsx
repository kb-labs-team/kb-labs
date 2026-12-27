import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

let mockSearchParams = new URLSearchParams();

vi.mock('react-router-dom', () => ({
  Navigate: ({ to }: { to: string }) => React.createElement('div', { 'data-navigate': to }),
  useSearchParams: () => [mockSearchParams, vi.fn()],
}));

import VersionsPage from '../../../src/studio/pages/VersionsPage.js';

describe('VersionsPage (S-462.4)', () => {
  it('redirects /p/release/versions cleanly to unified /p/release', () => {
    mockSearchParams = new URLSearchParams();
    expect(renderToStaticMarkup(React.createElement(VersionsPage))).toContain(
      'data-navigate="/p/release"',
    );
  });

  it('preserves ?promote= query param when redirecting to /p/release', () => {
    mockSearchParams = new URLSearchParams('promote=2.124.0-canary.1');
    expect(renderToStaticMarkup(React.createElement(VersionsPage))).toContain(
      'data-navigate="/p/release?promote=2.124.0-canary.1"',
    );
  });
});
