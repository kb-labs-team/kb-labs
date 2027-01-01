// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { parseInspectorTab, useAgentInspector } from '../../src/studio/hooks/useAgentInspector.js';

function createWrapper(initialEntry: string) {
  let latestSearch = '';
  const Wrapper = ({ children }: { children: React.ReactNode }) => {
    const LocationSpy = () => {
      latestSearch = useLocation().search;
      return null;
    };
    return React.createElement(
      MemoryRouter,
      { initialEntries: [initialEntry] },
      React.createElement(LocationSpy),
      children,
    );
  };
  return { Wrapper, getSearch: () => latestSearch };
}

describe('useAgentInspector', () => {
  it('parseInspectorTab accepts only valid tab names', () => {
    expect(parseInspectorTab('changes')).toBe('changes');
    expect(parseInspectorTab('plan')).toBe('plan');
    expect(parseInspectorTab('runs')).toBe('runs');
    expect(parseInspectorTab('context')).toBe('context');
    expect(parseInspectorTab(null)).toBeNull();
    expect(parseInspectorTab('')).toBeNull();
    expect(parseInspectorTab('unknown')).toBeNull();
  });

  it('opens, toggles, and closes inspector while preserving other query parameters', () => {
    const { Wrapper, getSearch } = createWrapper('/?session=s1');
    const { result } = renderHook(() => useAgentInspector(), { wrapper: Wrapper });

    expect(result.current.isOpen).toBe(false);
    expect(result.current.activeTab).toBeNull();

    act(() => {
      result.current.close();
    });
    expect(getSearch()).toBe('?session=s1');

    act(() => {
      result.current.toggle();
    });
    expect(result.current.isOpen).toBe(true);
    expect(result.current.activeTab).toBe('changes');
    expect(getSearch()).toBe('?session=s1&inspector=changes');

    act(() => {
      result.current.openTab('context');
    });
    expect(result.current.activeTab).toBe('context');
    expect(getSearch()).toBe('?session=s1&inspector=context');

    act(() => {
      result.current.toggle('plan');
    });
    expect(result.current.isOpen).toBe(false);
    expect(getSearch()).toBe('?session=s1');

    act(() => {
      result.current.toggle('plan');
    });
    expect(result.current.activeTab).toBe('plan');
    expect(getSearch()).toBe('?session=s1&inspector=plan');
  });

  it('cleans invalid inspector query parameters on mount', () => {
    const { Wrapper, getSearch } = createWrapper('/?session=s2&inspector=bogus');
    const { result } = renderHook(() => useAgentInspector(), { wrapper: Wrapper });

    expect(result.current.isOpen).toBe(false);
    expect(result.current.activeTab).toBeNull();
    expect(getSearch()).toBe('?session=s2');
  });
});
