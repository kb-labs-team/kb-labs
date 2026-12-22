// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { formatKeyCombo, useScopedHotkey } from './useScopedHotkey';

function HotkeyHarness({
  combo,
  handler,
  enabled = true,
  allowInInput = false,
}: {
  combo: string;
  handler: (event: KeyboardEvent) => void;
  enabled?: boolean;
  allowInInput?: boolean;
}) {
  useScopedHotkey(combo, handler, { enabled, allowInInput });
  return <input data-testid="input" />;
}

describe('useScopedHotkey', () => {
  it('fires on layout-independent event.code and prevents default', () => {
    const handler = vi.fn();
    render(<HotkeyHarness combo="KeyN" handler={handler} />);

    const event = new KeyboardEvent('keydown', { key: 'т', code: 'KeyN', cancelable: true });
    window.dispatchEvent(event);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('skips editable elements unless allowInInput is true and yields on defaultPrevented', () => {
    const handler = vi.fn();
    const { rerender } = render(<HotkeyHarness combo="KeyN" handler={handler} />);
    fireEvent.keyDown(screen.getByTestId('input'), { key: 'n', code: 'KeyN' });
    expect(handler).toHaveBeenCalledTimes(0);

    const prevented = new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', cancelable: true });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    expect(handler).toHaveBeenCalledTimes(0);

    rerender(<HotkeyHarness combo="KeyN" handler={handler} allowInInput />);
    fireEvent.keyDown(screen.getByTestId('input'), { key: 'n', code: 'KeyN' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('respects enabled: false and formats combos cleanly', () => {
    const handler = vi.fn();
    render(<HotkeyHarness combo="mod+KeyS" handler={handler} enabled={false} />);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true }));
    expect(handler).toHaveBeenCalledTimes(0);

    expect(formatKeyCombo('mod+shift+KeyS', true)).toEqual(['⇧', '⌘', 'S']);
    expect(formatKeyCombo('mod+KeyS', false)).toEqual(['Ctrl', 'S']);
  });
});
