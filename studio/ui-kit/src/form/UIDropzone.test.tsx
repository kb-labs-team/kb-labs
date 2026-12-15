import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UIDropzone } from './UIDropzone';

const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
const files = { types: ['Files'], files: [file] };

describe('UIDropzone', () => {
  // case: S-364.13
  it('shows a non-intercepting overlay for files and delivers one drop', () => {
    const onFiles = vi.fn();
    const { unmount } = render(<UIDropzone onFiles={onFiles} label="Drop files to attach"><textarea aria-label="Composer" /></UIDropzone>);
    const composer = screen.getByRole('textbox', { name: 'Composer' });
    fireEvent.dragEnter(composer, { dataTransfer: files });
    expect(screen.getByText('Drop files to attach')).toBeInTheDocument();
    fireEvent.dragOver(composer, { dataTransfer: files });
    fireEvent.drop(composer, { dataTransfer: files });
    expect(onFiles).toHaveBeenCalledOnce();
    expect(onFiles).toHaveBeenCalledWith([file]);
    expect(screen.queryByText('Drop files to attach')).not.toBeInTheDocument();
    unmount();
    fireEvent.drop(document.body, { dataTransfer: files });
    expect(onFiles).toHaveBeenCalledOnce();
  });

  // case: S-364.13
  it('leaves text drags and disabled zones alone and exposes the picker to children', () => {
    const onFiles = vi.fn();
    const { rerender } = render(<UIDropzone onFiles={onFiles} disabled>{({ openFilePicker }) =>
      <button onClick={openFilePicker}>Attach</button>}</UIDropzone>);
    const button = screen.getByRole('button', { name: 'Attach' });
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const click = vi.spyOn(picker, 'click');
    fireEvent.click(button);
    fireEvent.dragEnter(button, { dataTransfer: files });
    fireEvent.drop(button, { dataTransfer: files });
    expect(click).not.toHaveBeenCalled();
    expect(onFiles).not.toHaveBeenCalled();
    rerender(<UIDropzone onFiles={onFiles} accept="text/plain" multiple>{({ openFilePicker }) =>
      <button onClick={openFilePicker}>Attach</button>}</UIDropzone>);
    fireEvent.dragEnter(button, { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(screen.queryByText('Drop files here')).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(click).toHaveBeenCalledOnce();
    expect(picker).toHaveAttribute('accept', 'text/plain');
    fireEvent.change(picker, { target: { files: [file] } });
    expect(onFiles).toHaveBeenCalledWith([file]);
  });

  // case: S-364.13
  it('keeps the overlay across child transitions and clears it when leaving the zone', () => {
    render(<UIDropzone onFiles={vi.fn()}><textarea aria-label="Composer" /><button>Attach</button></UIDropzone>);
    const composer = screen.getByRole('textbox', { name: 'Composer' });
    const button = screen.getByRole('button', { name: 'Attach' });
    fireEvent.dragEnter(composer, { dataTransfer: files });
    fireEvent.dragEnter(button, { dataTransfer: files });
    const leaveForChild = new Event('dragleave', { bubbles: true });
    Object.defineProperty(leaveForChild, 'relatedTarget', { value: button });
    fireEvent(composer, leaveForChild);
    expect(screen.getByText('Drop files here')).toBeInTheDocument();
    fireEvent.dragLeave(button, { dataTransfer: files });
    expect(screen.queryByText('Drop files here')).not.toBeInTheDocument();
  });
});
