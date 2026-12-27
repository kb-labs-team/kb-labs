import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

let mockSearchParams = new URLSearchParams();

vi.mock('react-router-dom', () => ({
  useSearchParams: () => [mockSearchParams, vi.fn()],
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, unknown>, fallback?: string) => fallback ?? _key,
  }),
  useData: () => ({ data: undefined, isLoading: false }),
  UIAccordion: () => null,
  UIDescriptions: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  UIDescriptionsItem: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  UIPage: ({ width, children }: { width?: string; children?: React.ReactNode }) =>
    React.createElement('main', { 'data-width': width }, children),
  UIPageHeader: ({
    title,
    actions,
  }: {
    title?: string;
    actions?: React.ReactNode;
  }) => React.createElement('header', null, React.createElement('h1', null, title), actions),
  UISegmented: ({ options }: { options: Array<{ label: string; value: string }> }) =>
    React.createElement('div', { 'data-ui': 'mode-switch' }, options.map((o) => o.label).join('|')),
  UISelect: ({ placeholder }: { placeholder?: string }) =>
    React.createElement('div', { 'data-ui': 'scope-select' }, placeholder),
  UISpace: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  UITag: ({ children }: { children?: React.ReactNode }) => React.createElement('span', null, children),
}));

vi.mock('../../../src/studio/components/train/ReleaseTrainStepper.js', () => ({
  ReleaseTrainStepper: () => React.createElement('div', { 'data-ui': 'train-stepper' }),
}));

vi.mock('../../../src/studio/components/ReleaseStepper.js', () => ({
  ReleaseStepper: () => React.createElement('div', { 'data-ui': 'legacy-stepper' }),
}));

import PreparePage from '../../../src/studio/pages/PreparePage.js';

describe('PreparePage (S-462.4)', () => {
  it('defaults to Release Train mode without scope selector', () => {
    mockSearchParams = new URLSearchParams();
    const html = renderToStaticMarkup(React.createElement(PreparePage));
    expect(html).toContain('data-width="wide"');
    expect(html).toContain('data-ui="train-stepper"');
    expect(html).not.toContain('data-ui="scope-select"');
  });

  it('shows scope selector only in Package flow (mode=legacy)', () => {
    mockSearchParams = new URLSearchParams('mode=legacy');
    const html = renderToStaticMarkup(React.createElement(PreparePage));
    expect(html).toContain('data-ui="legacy-stepper"');
    expect(html).toContain('data-ui="scope-select"');
  });
});
