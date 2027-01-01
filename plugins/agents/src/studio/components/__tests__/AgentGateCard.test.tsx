// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentGateCard } from '../AgentGateCard.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('AgentGateCard', () => {
  it('renders title, risk tag, body, footerLeft, and default action labels', () => {
    const onDecline = vi.fn();
    const onApproveOnce = vi.fn();

    render(
      <AgentGateCard
        title="Run shell command"
        risk="high"
        footerLeft={<span>Session scoped</span>}
        onDecline={onDecline}
        onApproveOnce={onApproveOnce}
      >
        <code>git status</code>
      </AgentGateCard>,
    );

    expect(screen.getByText('Run shell command')).toBeInTheDocument();
    expect(screen.getByText('high risk')).toBeInTheDocument();
    expect(screen.getByText('git status')).toBeInTheDocument();
    expect(screen.getByText('Session scoped')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));

    expect(onDecline).toHaveBeenCalledTimes(1);
    expect(onApproveOnce).toHaveBeenCalledTimes(1);
  });

  it('uses custom labels, onApprovePrimary on click, and disables buttons when busy', () => {
    const onDecline = vi.fn();
    const onApproveOnce = vi.fn();
    const onApprovePrimary = vi.fn();

    const { rerender } = render(
      <AgentGateCard
        title="Activate plugin"
        declineLabel="Cancel"
        approveLabel="Allow always"
        error="Permission check failed"
        onDecline={onDecline}
        onApproveOnce={onApproveOnce}
        onApprovePrimary={onApprovePrimary}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Permission check failed');

    fireEvent.click(screen.getByRole('button', { name: 'Allow always' }));
    expect(onApprovePrimary).toHaveBeenCalledTimes(1);
    expect(onApproveOnce).not.toHaveBeenCalled();

    rerender(
      <AgentGateCard
        title="Activate plugin"
        declineLabel="Cancel"
        approveLabel="Allow always"
        busy
        onDecline={onDecline}
        onApproveOnce={onApproveOnce}
        onApprovePrimary={onApprovePrimary}
      />,
    );

    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Allow always' })).toBeDisabled();
  });

  it('handles Y shortcut strictly for one-shot approval and never rejects on Escape', () => {
    const onDecline = vi.fn();
    const onApproveOnce = vi.fn();
    const onApprovePrimary = vi.fn();

    const { container, rerender } = render(
      <AgentGateCard
        title="Confirm action"
        onDecline={onDecline}
        onApproveOnce={onApproveOnce}
        onApprovePrimary={onApprovePrimary}
      />,
    );

    const card = container.firstElementChild as HTMLElement;
    fireEvent.keyDown(card, { key: 'Escape' });
    expect(onDecline).not.toHaveBeenCalled();
    expect(onApproveOnce).not.toHaveBeenCalled();

    fireEvent.keyDown(card, { key: 'y', ctrlKey: true });
    fireEvent.keyDown(card, { key: 'y', metaKey: true });
    fireEvent.keyDown(card, { key: 'y', altKey: true });
    expect(onApproveOnce).not.toHaveBeenCalled();

    fireEvent.keyDown(card, { key: 'y' });
    fireEvent.keyDown(card, { key: 'Y' });
    expect(onApproveOnce).toHaveBeenCalledTimes(2);
    expect(onApprovePrimary).not.toHaveBeenCalled();

    rerender(
      <AgentGateCard
        title="Confirm action"
        busy
        onDecline={onDecline}
        onApproveOnce={onApproveOnce}
        onApprovePrimary={onApprovePrimary}
      />,
    );
    fireEvent.keyDown(card, { key: 'y' });
    expect(onApproveOnce).toHaveBeenCalledTimes(2);
  });

  it('counts down to expiry and hides actions and blocks Y when expired', () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    vi.setSystemTime(now);

    const onDecline = vi.fn();
    const onApproveOnce = vi.fn();

    const { container } = render(
      <AgentGateCard
        title="Timed approval"
        expiresAt={new Date(now + 2_000).toISOString()}
        onDecline={onDecline}
        onApproveOnce={onApproveOnce}
      />,
    );

    expect(screen.getByText('Expires in 2s')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText('Expires in 1s')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText('Request expired')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();

    const card = container.firstElementChild as HTMLElement;
    fireEvent.keyDown(card, { key: 'y' });
    expect(onApproveOnce).not.toHaveBeenCalled();
  });
});
