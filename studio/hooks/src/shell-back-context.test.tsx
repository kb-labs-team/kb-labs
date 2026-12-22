import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ShellBackProvider, useActiveShellBack, useShellBack } from './shell-back-context';

function Probe() {
  const active = useActiveShellBack();
  if (!active) {
    return <div data-testid="state">none</div>;
  }
  if (active.hidden) {
    return <div data-testid="state">hidden</div>;
  }
  return (
    <div data-testid="state">
      <span>{active.label ?? 'unnamed'}:{active.to ?? 'handler'}</span>
      {active.onBack && (
        <button type="button" onClick={active.onBack}>trigger</button>
      )}
    </div>
  );
}

function Registrant({
  to,
  label,
  hidden,
  onBack,
}: {
  to?: string;
  label?: string;
  hidden?: boolean;
  onBack?: () => void;
}) {
  useShellBack({ to, label, hidden, onBack });
  return null;
}

describe('ShellBackProvider & useShellBack', () => {
  it('registers, prioritizes nested LIFO entries, and cleans up on unmount', () => {
    const { rerender } = render(
      <ShellBackProvider>
        <Probe />
        <Registrant to="/p/workflows/runs" label="Back to Runs" />
      </ShellBackProvider>,
    );
    expect(screen.getByTestId('state').textContent).toContain('Back to Runs:/p/workflows/runs');

    rerender(
      <ShellBackProvider>
        <Probe />
        <Registrant to="/p/workflows/runs" label="Back to Runs" />
        <Registrant to="/p/workflows/definitions" label="Back to Definitions" />
      </ShellBackProvider>,
    );
    expect(screen.getByTestId('state').textContent).toContain('Back to Definitions:/p/workflows/definitions');

    rerender(
      <ShellBackProvider>
        <Probe />
        <Registrant to="/p/workflows/runs" label="Back to Runs" />
      </ShellBackProvider>,
    );
    expect(screen.getByTestId('state').textContent).toContain('Back to Runs:/p/workflows/runs');

    rerender(
      <ShellBackProvider>
        <Probe />
      </ShellBackProvider>,
    );
    expect(screen.getByTestId('state').textContent).toBe('none');
  });

  it('supports hidden override and stable inline onBack callbacks', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(
      <ShellBackProvider>
        <Probe />
        <Registrant label="Back to chat" onBack={() => first()} />
      </ShellBackProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'trigger' }));
    expect(first).toHaveBeenCalledTimes(1);

    rerender(
      <ShellBackProvider>
        <Probe />
        <Registrant label="Back to chat" onBack={() => second()} />
      </ShellBackProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'trigger' }));
    expect(second).toHaveBeenCalledTimes(1);

    rerender(
      <ShellBackProvider>
        <Probe />
        <Registrant hidden />
      </ShellBackProvider>,
    );
    expect(screen.getByTestId('state').textContent).toBe('hidden');
  });
});
