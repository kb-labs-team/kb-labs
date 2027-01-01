// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAgentHotkeys } from '../../src/studio/hooks/useAgentHotkeys.js';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('useAgentHotkeys', () => {
  it('ignores shortcuts when disabled or already defaultPrevented', () => {
    const onNewChat = vi.fn();
    const onToggleInspector = vi.fn();
    const onTogglePlanMode = vi.fn();
    const onEscapeLayer = vi.fn(() => true);

    const { rerender } = renderHook(
      ({ enabled }) => useAgentHotkeys({
        enabled,
        onNewChat,
        onToggleInspector,
        onTogglePlanMode,
        onEscapeLayer,
      }),
      { initialProps: { enabled: false } },
    );

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, cancelable: true }));
    expect(onNewChat).not.toHaveBeenCalled();

    rerender({ enabled: true });
    const prevented = new KeyboardEvent('keydown', { key: 'n', metaKey: true, cancelable: true });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    expect(onNewChat).not.toHaveBeenCalled();
  });

  it('handles Mod+N and Mod+. outside editables/dialogs only', () => {
    const onNewChat = vi.fn();
    const onToggleInspector = vi.fn();
    const onTogglePlanMode = vi.fn();
    const onEscapeLayer = vi.fn(() => false);

    const { unmount } = renderHook(() => useAgentHotkeys({
      enabled: true,
      onNewChat,
      onToggleInspector,
      onTogglePlanMode,
      onEscapeLayer,
    }));

    const newChatEvent = new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, cancelable: true });
    window.dispatchEvent(newChatEvent);
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(newChatEvent.defaultPrevented).toBe(true);

    const inspectorEvent = new KeyboardEvent('keydown', { key: '.', metaKey: true, cancelable: true });
    window.dispatchEvent(inspectorEvent);
    expect(onToggleInspector).toHaveBeenCalledTimes(1);
    expect(inspectorEvent.defaultPrevented).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, shiftKey: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '.', metaKey: true, altKey: true, cancelable: true }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onToggleInspector).toHaveBeenCalledTimes(1);

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: '.', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onToggleInspector).toHaveBeenCalledTimes(1);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const btn = document.createElement('button');
    dialog.appendChild(btn);
    document.body.appendChild(dialog);
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true }));
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: '.', metaKey: true, bubbles: true, cancelable: true }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onToggleInspector).toHaveBeenCalledTimes(1);

    unmount();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, cancelable: true }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it('toggles plan mode only for Shift+Tab inside the composer textarea', () => {
    const onTogglePlanMode = vi.fn();

    renderHook(() => useAgentHotkeys({
      enabled: true,
      onNewChat: vi.fn(),
      onTogglePlanMode,
      onEscapeLayer: () => false,
    }));

    const otherTextarea = document.createElement('textarea');
    document.body.appendChild(otherTextarea);
    otherTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(onTogglePlanMode).not.toHaveBeenCalled();

    const composer = document.createElement('textarea');
    composer.dataset.agentComposer = 'true';
    document.body.appendChild(composer);

    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, metaKey: true, bubbles: true, cancelable: true }));
    expect(onTogglePlanMode).not.toHaveBeenCalled();

    const shiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    composer.dispatchEvent(shiftTab);
    expect(onTogglePlanMode).toHaveBeenCalledTimes(1);
    expect(shiftTab.defaultPrevented).toBe(true);
  });

  it('prevents default on Escape only when onEscapeLayer returns true', () => {
    let handled = false;
    const onEscapeLayer = vi.fn(() => handled);

    renderHook(() => useAgentHotkeys({
      enabled: true,
      onNewChat: vi.fn(),
      onTogglePlanMode: vi.fn(),
      onEscapeLayer,
    }));

    const unhandledEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    window.dispatchEvent(unhandledEvent);
    expect(onEscapeLayer).toHaveBeenCalledTimes(1);
    expect(unhandledEvent.defaultPrevented).toBe(false);

    handled = true;
    const handledEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    window.dispatchEvent(handledEvent);
    expect(onEscapeLayer).toHaveBeenCalledTimes(2);
    expect(handledEvent.defaultPrevented).toBe(true);
  });
});
