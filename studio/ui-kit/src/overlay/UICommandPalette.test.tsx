import * as React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UICommandPalette, type UICommandPaletteItem } from './UICommandPalette';

function command(id: string, label: string, section: string): UICommandPaletteItem {
  return { id, label, section, onSelect: vi.fn() };
}

describe('UICommandPalette', () => {
  // case: S-120.14
  it('navigates in displayed section order and invokes the active command', async () => {
    const items = [
      command('one', 'Dashboard', 'Pages'),
      command('two', 'Settings', 'Settings'),
      command('three', 'Projects', 'Pages'),
    ];
    const close = vi.fn();
    render(<UICommandPalette open items={items} onClose={close} />);
    const dialog = screen.getByRole('dialog', { name: 'Search Studio' });
    const input = within(dialog).getByRole('combobox');
    await waitFor(() => expect(input).toHaveFocus(), { timeout: 5000 });
    expect(within(dialog).getAllByRole('option').map(option => option.textContent))
      .toEqual(['Dashboard', 'Projects', 'Settings']);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(within(dialog).getByRole('option', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(items[2]?.onSelect).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  // case: S-120.14
  it('searches descriptions and keywords, prioritizes titles, and resets on reopen', () => {
    const items = [
      { ...command('one', 'Reports', 'Pages'), description: 'Dashboard activity' },
      { ...command('two', 'Dashboard', 'Pages'), keywords: ['home'] },
    ];
    const close = vi.fn();
    const { rerender } = render(<UICommandPalette open items={items} onClose={close} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'dashboard' } });
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Dashboard');
    fireEvent.change(input, { target: { value: 'home' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.change(input, { target: { value: 'missing' } });
    expect(screen.getByText(/No results/)).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(close).toHaveBeenCalled();
    rerender(<UICommandPalette open={false} items={items} onClose={close} />);
    rerender(<UICommandPalette open items={items} onClose={close} />);
    expect(screen.getByRole('combobox')).toHaveValue('');
  });
});
