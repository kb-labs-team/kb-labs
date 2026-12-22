// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { UIConfirmModal } from './UIConfirmModal';

describe('UIConfirmModal', () => {
  it('renders confirmation copy and invokes callbacks', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <UIConfirmModal
        open
        title="Revoke token?"
        description="This token will immediately stop working."
        confirmLabel="Revoke"
        danger
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByText('Revoke token?')).toBeDefined();
    expect(screen.getByText('This token will immediately stop working.')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(onConfirm).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
