// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIKbd } from './UIKbd';

describe('UIKbd', () => {
  it('formats mod key combos for macOS and non-mac platforms', () => {
    const { rerender } = render(<UIKbd keys="mod+shift+k" isMac />);
    expect(screen.getByText('⌘')).toBeDefined();
    expect(screen.getByText('⇧')).toBeDefined();
    expect(screen.getByText('K')).toBeDefined();

    rerender(<UIKbd keys={['mod', 'KeyS']} isMac={false} />);
    expect(screen.getByText('Ctrl')).toBeDefined();
    expect(screen.getByText('S')).toBeDefined();
  });

  it('renders raw children when keys prop is omitted', () => {
    render(<UIKbd size="sm">?</UIKbd>);
    expect(screen.getByText('?').tagName).toBe('KBD');
  });
});
