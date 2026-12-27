import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@kb-labs/sdk/studio', () => ({
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, unknown>, fallback?: string) => fallback ?? _key,
  }),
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
}));

vi.mock('../../../src/studio/components/VersionsTab.js', () => ({
  VersionsTab: () => React.createElement('div', { 'data-ui': 'versions-tab' }),
}));

import VersionsPage from '../../../src/studio/pages/VersionsPage.js';

describe('VersionsPage (S-462.4)', () => {
  it('renders wide read-only Versions page without scope selector or primary header CTA', () => {
    const html = renderToStaticMarkup(React.createElement(VersionsPage));
    expect(html).toContain('data-width="wide"');
    expect(html).toContain('Versions');
    expect(html).toContain('data-ui="versions-tab"');
    expect(html).not.toContain('Prepare release');
    expect(html).not.toContain('scope-select');
  });
});
