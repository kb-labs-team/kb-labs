// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LogRow } from '../components/LogRow';

describe('LogRow', () => {
  // case: S-270.7
  it('expands and collapses log details with Enter and Space keys', async () => {
    const { container } = render(<LogRow log={{ time: '2026-01-01T00:00:00Z', level: 'error', msg: 'Failed request' }} />);
    const user = userEvent.setup();
    const row = screen.getByRole('button', { name: /Failed request/ });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('pre, code')).toBeNull();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('pre, code')).not.toBeNull();
    expect(screen.getByText(/"msg": "Failed request"/)).toBeTruthy();
    await user.keyboard('{Enter}');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('pre, code')).toBeNull();

    await user.keyboard(' ');
    expect(row.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard(' ');
    expect(row.getAttribute('aria-expanded')).toBe('false');
  });

  // case: S-378.5
  it('renders string err message inline instead of generic Error label', () => {
    render(
      <LogRow
        log={{
          id: 'log-str-err',
          time: '2026-01-01T12:00:00.000Z',
          level: 'warn',
          msg: 'Job failed',
          err: 'database is locked',
        }}
      />,
    );
    const row = screen.getByRole('button', { name: /Job failed/ });
    expect(row.textContent).toContain('database is locked');
  });

  // case: S-378.5
  it('renders millisecond timestamp, metadata badges, and triggers onInspect without toggling expand', async () => {
    const onInspect = vi.fn();
    const log = {
      id: 'log-1',
      time: '2026-01-01T12:34:56.789Z',
      level: 'error' as const,
      msg: 'Plugin route mount failed',
      serviceId: 'rest',
      plugin: '@kb-labs/agents',
      reasonCode: 'route_mount_failed',
    };
    render(<LogRow log={log} onInspect={onInspect} />);
    const user = userEvent.setup();
    const row = screen.getByRole('button', { name: /Plugin route mount failed/ });
    expect(row.textContent).toContain('789');
    expect(row.textContent).toContain('rest');
    expect(row.textContent).toContain('@kb-labs/agents');
    expect(row.textContent).toContain('route_mount_failed');

    const inspectBtn = screen.getByRole('button', { name: /Inspect/i });
    await user.click(inspectBtn);
    expect(onInspect).toHaveBeenCalledWith(log);
    expect(row.getAttribute('aria-expanded')).toBe('false');
  });
});
