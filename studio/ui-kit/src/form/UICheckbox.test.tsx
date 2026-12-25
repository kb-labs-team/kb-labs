/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { UICheckbox } from './UICheckbox';

describe('UICheckbox', () => {
  it('toggles interactively and reports checked boolean', () => {
    const onChange = vi.fn();
    render(<UICheckbox onChange={onChange}>Read projects</UICheckbox>);

    const input = screen.getByRole('checkbox', { name: 'Read projects' });
    fireEvent.click(input);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('renders description directly beneath the label', () => {
    render(
      <UICheckbox checked description="projects:read">
        Read projects
      </UICheckbox>,
    );

    expect(screen.getByText('Read projects')).toBeTruthy();
    expect(screen.getByText('projects:read')).toBeTruthy();
  });

  it('marks readOnly checkbox non-interactive and ignores clicks', () => {
    const onChange = vi.fn();
    const { container } = render(
      <UICheckbox checked readOnly description="projects:read" onChange={onChange}>
        Read projects
      </UICheckbox>,
    );

    const input = screen.getByRole('checkbox', { name: /Read projects/i }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('aria-readonly')).toBe('true');
    expect(container.querySelector('[data-readonly="true"]')).toBeTruthy();

    fireEvent.click(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('ignores clicks when disabled', () => {
    const onChange = vi.fn();
    render(
      <UICheckbox disabled onChange={onChange}>
        Force push
      </UICheckbox>,
    );

    const input = screen.getByRole('checkbox', { name: 'Force push' }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('aria-readonly')).toBeNull();

    fireEvent.click(input);
    expect(onChange).not.toHaveBeenCalled();
  });
});
