// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ViewModeSelector } from '../components/shared/ViewModeSelector.js';

const views = {
  triage: { label: 'Triage' },
  board: { label: 'Board' },
  table: { label: 'Table' },
} as const;

describe('ViewModeSelector', () => {
  it('exposes labeled radio options and announces the selected view', () => {
    const onChange = vi.fn();
    render(<ViewModeSelector views={views} current="triage" onChange={onChange} />);

    expect(screen.getByRole('radiogroup', { name: 'View mode' })).toBeTruthy();
    expect((screen.getByRole('radio', { name: 'Triage' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('radio', { name: 'Board' }) as HTMLInputElement).checked).toBe(false);
    screen.getByRole('radio', { name: 'Table' }).click();
    expect(onChange).toHaveBeenCalledWith('table');
  });
});
