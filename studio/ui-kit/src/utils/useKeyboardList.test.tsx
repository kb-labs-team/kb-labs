// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useKeyboardList } from './useKeyboardList';

function DemoList({
  count = 3,
  loop = true,
  vimKeys = false,
  onSelect = vi.fn(),
  onEscape = vi.fn(),
}: {
  count?: number;
  loop?: boolean;
  vimKeys?: boolean;
  onSelect?: (i: number) => void;
  onEscape?: () => void;
}) {
  const { activeIndex, onKeyDown, getItemProps } = useKeyboardList({
    count,
    loop,
    vimKeys,
    onSelect,
    onEscape,
  });

  return (
    <div data-testid="list" tabIndex={0} onKeyDown={onKeyDown}>
      <span data-testid="active">{activeIndex}</span>
      <input data-testid="search" />
      {Array.from({ length: count }, (_, idx) => (
        <div key={idx} role="option" {...getItemProps(idx)}>
          Item {idx}
        </div>
      ))}
    </div>
  );
}

describe('useKeyboardList', () => {
  it('moves with ArrowDown/ArrowUp, loops, jumps Home/End, selects and escapes', () => {
    const onSelect = vi.fn();
    const onEscape = vi.fn();
    render(<DemoList count={3} loop onSelect={onSelect} onEscape={onEscape} />);
    const list = screen.getByTestId('list');

    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(screen.getByTestId('active').textContent).toBe('0');

    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(screen.getByTestId('active').textContent).toBe('2');

    fireEvent.keyDown(list, { key: 'Home' });
    expect(screen.getByTestId('active').textContent).toBe('0');

    fireEvent.keyDown(list, { key: 'End' });
    expect(screen.getByTestId('active').textContent).toBe('2');

    fireEvent.keyDown(list, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(2);

    fireEvent.keyDown(list, { key: 'Escape' });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('ignores keys originating from editable inputs and supports vimKeys', () => {
    render(<DemoList count={3} vimKeys />);
    const input = screen.getByTestId('search');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('active').textContent).toBe('-1');

    const list = screen.getByTestId('list');
    fireEvent.keyDown(list, { key: 'j', code: 'KeyJ' });
    expect(screen.getByTestId('active').textContent).toBe('0');
  });
});
