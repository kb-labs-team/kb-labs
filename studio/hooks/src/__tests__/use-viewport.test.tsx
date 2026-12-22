import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useMediaQuery } from '../use-media-query.js';
import { useViewport } from '../use-viewport.js';

type Listener = (event: MediaQueryListEvent) => void;

function mockMatchMedia(initial: Record<string, boolean>) {
  const listeners = new Map<string, Set<Listener>>();
  const state = new Map(Object.entries(initial));

  const fn = vi.fn((query: string): MediaQueryList => {
    const queryListeners = listeners.get(query) ?? new Set<Listener>();
    listeners.set(query, queryListeners);
    return {
      matches: state.get(query) ?? false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => queryListeners.add(cb as Listener),
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => queryListeners.delete(cb as Listener),
      addListener: (cb: ((this: MediaQueryList, ev: MediaQueryListEvent) => void) | null) => {
        if (cb) {
          queryListeners.add(cb as Listener);
        }
      },
      removeListener: (cb: ((this: MediaQueryList, ev: MediaQueryListEvent) => void) | null) => {
        if (cb) {
          queryListeners.delete(cb as Listener);
        }
      },
      dispatchEvent: () => true,
    };
  });

  vi.stubGlobal('matchMedia', fn);

  return {
    set(query: string, matches: boolean) {
      state.set(query, matches);
      for (const cb of listeners.get(query) ?? []) {
        cb({ matches, media: query } as MediaQueryListEvent);
      }
    },
  };
}

describe('useMediaQuery & useViewport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tracks media query changes', () => {
    /* eslint-disable @typescript-eslint/naming-convention -- CSS media query keys */
    const media = mockMatchMedia({ '(max-width: 767px)': false });
    /* eslint-enable @typescript-eslint/naming-convention */
    const { result } = renderHook(() => useMediaQuery('(max-width: 767px)'));
    expect(result.current).toBe(false);

    act(() => {
      media.set('(max-width: 767px)', true);
    });
    expect(result.current).toBe(true);
  });

  it('maps mobile, tablet, desktop, and wide tiers correctly', () => {
    /* eslint-disable @typescript-eslint/naming-convention -- CSS media query keys */
    const media = mockMatchMedia({
      '(max-width: 767px)': true,
      '(min-width: 768px) and (max-width: 1023px)': false,
      '(min-width: 1280px)': false,
      '(pointer: coarse)': true,
    });
    /* eslint-enable @typescript-eslint/naming-convention */

    const { result } = renderHook(() => useViewport());
    expect(result.current).toEqual({
      tier: 'mobile',
      isMobile: true,
      isTablet: false,
      isDesktop: false,
      isWide: false,
      isTouch: true,
    });

    act(() => {
      media.set('(max-width: 767px)', false);
      media.set('(min-width: 768px) and (max-width: 1023px)', true);
    });
    expect(result.current.tier).toBe('tablet');
    expect(result.current.isTablet).toBe(true);

    act(() => {
      media.set('(min-width: 768px) and (max-width: 1023px)', false);
      media.set('(min-width: 1280px)', true);
    });
    expect(result.current.tier).toBe('wide');
    expect(result.current.isDesktop).toBe(true);
    expect(result.current.isWide).toBe(true);
  });
});
