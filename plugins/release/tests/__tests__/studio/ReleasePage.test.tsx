import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

let mockSearchParams = new URLSearchParams();

vi.mock('react-router-dom', () => ({
  Navigate: ({ to }: { to: string }) => React.createElement('div', { 'data-navigate': to }),
  useNavigate: () => vi.fn(),
  useSearchParams: () => [mockSearchParams, vi.fn()],
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, unknown>, fallback?: string) => fallback ?? _key,
  }),
  useData: () => ({ data: undefined, isLoading: false }),
  UIButton: ({ children, variant }: { children?: React.ReactNode; variant?: string }) =>
    React.createElement('button', { type: 'button', 'data-variant': variant ?? 'default' }, children),
  UIPage: ({ width, children }: { width?: string; children?: React.ReactNode }) =>
    React.createElement('main', { 'data-width': width }, children),
  UIPageHeader: ({
    title,
    description,
    actions,
  }: {
    title?: string;
    description?: string;
    actions?: React.ReactNode;
  }) =>
    React.createElement('header', null, React.createElement('h1', null, title), description, actions),
  UISelect: ({ placeholder }: { placeholder?: string }) =>
    React.createElement('div', { 'data-ui': 'scope-select' }, placeholder),
}));

vi.mock('../../../src/studio/components/OverviewTab.js', () => ({
  OverviewTab: () => React.createElement('div', { 'data-ui': 'overview-tab' }),
}));

import ReleasePage from '../../../src/studio/pages/ReleasePage.js';

describe('ReleasePage (S-462.4)', () => {
  it('renders wide Overview page with scope selector and Prepare release button', () => {
    mockSearchParams = new URLSearchParams();
    const html = renderToStaticMarkup(React.createElement(ReleasePage));
    expect(html).toContain('data-width="wide"');
    expect(html).toContain('data-ui="scope-select"');
    expect(html).toContain('Prepare release');
    expect(html).toContain('data-ui="overview-tab"');
  });

  it('redirects legacy ?tab=settings deep link cleanly while preserving query params', () => {
    mockSearchParams = new URLSearchParams('tab=settings&scope=root');
    const html = renderToStaticMarkup(React.createElement(ReleasePage));
    expect(html).toContain('data-navigate="/p/release/settings?scope=root"');
  });

  it('redirects legacy ?tab=reliability and ?tab=versions deep links cleanly', () => {
    mockSearchParams = new URLSearchParams('tab=reliability');
    expect(renderToStaticMarkup(React.createElement(ReleasePage))).toContain(
      'data-navigate="/p/release/reliability"',
    );
    mockSearchParams = new URLSearchParams('tab=versions&promote=2.0.0-canary.1');
    expect(renderToStaticMarkup(React.createElement(ReleasePage))).toContain(
      'data-navigate="/p/release/versions?promote=2.0.0-canary.1"',
    );
  });
});
