import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { UIMarkdownEditor } from './UIMarkdownEditor';

describe('UIMarkdownEditor', () => {
  // case: S-374.5
  it('edits controlled markdown and switches to rendered preview', () => {
    const onChange = vi.fn();
    render(<UIMarkdownEditor value="# Project notes" onChange={onChange} aria-label="Instructions" />);
    const input = screen.getByRole('textbox', { name: 'Instructions' });
    fireEvent.change(input, { target: { value: '# Updated' } });
    expect(onChange).toHaveBeenCalledWith('# Updated');
    fireEvent.click(screen.getByRole('radio', { name: 'Preview' }));
    expect(screen.getByRole('heading', { name: 'Project notes' })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Write' }));
    expect(screen.getByRole('textbox', { name: 'Instructions' })).toBeTruthy();
  });

  // case: S-374.5
  it('shows both panes for split mode and prevents edits when disabled', () => {
    const onChange = vi.fn();
    render(<UIMarkdownEditor value="**Ready**" onChange={onChange} preview="split" disabled />);
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    expect(screen.getByText('Ready').tagName).toBe('STRONG');
    expect(screen.queryByRole('radio', { name: 'Preview' })).toBeNull();
  });
});
