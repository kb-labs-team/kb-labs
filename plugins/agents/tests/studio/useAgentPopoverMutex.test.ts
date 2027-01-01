// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useAgentPopoverMutex } from '../../src/studio/hooks/useAgentPopoverMutex.js';

describe('useAgentPopoverMutex', () => {
  it('allows at most one active popover at a time', () => {
    const { result } = renderHook(() => useAgentPopoverMutex());

    expect(result.current.activePopover).toBeNull();
    expect(result.current.isOpen('add')).toBe(false);
    expect(result.current.isOpen('model')).toBe(false);

    act(() => {
      result.current.setOpen('add', true);
    });
    expect(result.current.activePopover).toBe('add');
    expect(result.current.isOpen('add')).toBe(true);

    act(() => {
      result.current.setOpen('model', true);
    });
    expect(result.current.activePopover).toBe('model');
    expect(result.current.isOpen('add')).toBe(false);
    expect(result.current.isOpen('model')).toBe(true);

    // Closing a non-active popover leaves the active one open.
    act(() => {
      result.current.setOpen('add', false);
    });
    expect(result.current.activePopover).toBe('model');

    act(() => {
      result.current.setOpen('model', false);
    });
    expect(result.current.activePopover).toBeNull();

    act(() => {
      result.current.setOpen('profile', true);
      result.current.closeAll();
    });
    expect(result.current.activePopover).toBeNull();
  });
});
