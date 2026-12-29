import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

let mockSearchParams = new URLSearchParams();
const mockNavigate = vi.fn();

vi.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useSearchParams: () => [mockSearchParams, vi.fn()],
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, unknown>, fallback?: string) => fallback ?? _key,
  }),
  useData: () => ({ data: undefined, isLoading: false }),
  UIButton: ({
    children,
    variant,
    size,
    onClick,
  }: {
    children?: React.ReactNode;
    variant?: string;
    size?: string;
    onClick?: () => void;
  }) =>
    React.createElement(
      'button',
      { type: 'button', 'data-variant': variant, 'data-size': size, onClick },
      children,
    ),
  UIIcon: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name }),
  UIPage: ({ width, children }: { width?: string; children?: React.ReactNode }) =>
    React.createElement('main', { 'data-width': width }, children),
  UIPageHeader: ({
    title,
    actions,
  }: {
    title?: string;
    actions?: React.ReactNode;
  }) => React.createElement('header', null, React.createElement('h1', null, title), actions),
  UISelect: ({ placeholder }: { placeholder?: string }) =>
    React.createElement('div', { 'data-ui': 'scope-select' }, placeholder),
}));

vi.mock('../../../src/studio/components/train/ReleaseTrainStepper.js', () => ({
  ReleaseTrainStepper: () => React.createElement('div', { 'data-ui': 'train-stepper' }),
}));

vi.mock('../../../src/studio/components/ReleaseStepper.js', () => ({
  ReleaseStepper: () => React.createElement('div', { 'data-ui': 'legacy-stepper' }),
}));

import PreparePage from '../../../src/studio/pages/PreparePage.js';

describe('PreparePage (S-466.4)', () => {
  it('defaults to Release Train mode without header segmented toggle or scope selector', () => {
    mockSearchParams = new URLSearchParams();
    const html = renderToStaticMarkup(React.createElement(PreparePage));
    expect(html).toContain('data-width="wide"');
    expect(html).toContain('New release');
    expect(html).toContain('Releases');
    expect(html).toContain('data-ui="train-stepper"');
    expect(html).not.toContain('data-ui="mode-switch"');
    expect(html).not.toContain('data-ui="scope-select"');
    expect(html).toContain('kb-rel-prepare-footer');
    expect(html).toContain('Need legacy single-package flow?');
  });

  it('shows scope selector only in legacy Package release flow without redundant scope accordion', () => {
    mockSearchParams = new URLSearchParams('mode=legacy');
    const html = renderToStaticMarkup(React.createElement(PreparePage));
    expect(html).toContain('Package release');
    expect(html).toContain('Releases');
    expect(html).toContain('data-ui="legacy-stepper"');
    expect(html).toContain('data-ui="scope-select"');
    expect(html).not.toContain('data-ui="mode-switch"');
    expect(html).not.toContain('kb-rel-disclosure');
    expect(html).toContain('kb-rel-prepare-footer');
    expect(html).toContain('Switch to Release Train');
  });
});
