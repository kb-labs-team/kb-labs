// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StudioSystemHostProvider,
  isValidStudioSystemTarget,
  useStudioSystem,
  type StudioSystemBridge,
  type StudioSystemTarget,
} from './system-context.js';

afterEach(() => {
  cleanup();
});

function Probe({ target }: { target: StudioSystemTarget }) {
  const sys = useStudioSystem();
  const allowed = sys.canOpen(target);
  return (
    <div>
      <span data-testid="allowed">{String(allowed)}</span>
      <button type="button" onClick={() => sys.open(target, { presentation: 'drawer' })}>
        open
      </button>
    </div>
  );
}

describe('useStudioSystem & StudioSystemHostProvider (S-508.1–S-508.3)', () => {
  it('returns safe unavailable fallback outside StudioSystemHostProvider', () => {
    render(<Probe target={{ kind: 'account.connections', tab: 'connect', client: 'agy' }} />);
    expect(screen.getByTestId('allowed').textContent).toBe('false');
  });

  it('delegates canOpen and open to the installed StudioSystemHostProvider', () => {
    const bridge: StudioSystemBridge = {
      canOpen: vi.fn((t) => t.kind === 'account.connections'),
      open: vi.fn<StudioSystemBridge['open']>(() => ({ opened: true, mode: 'drawer' })),
    };

    render(
      <StudioSystemHostProvider bridge={bridge}>
        <Probe target={{ kind: 'account.connections', tab: 'connect', client: 'codex' }} />
      </StudioSystemHostProvider>,
    );

    expect(screen.getByTestId('allowed').textContent).toBe('true');
    screen.getByRole('button', { name: 'open' }).click();
    expect(bridge.open).toHaveBeenCalledWith(
      { kind: 'account.connections', tab: 'connect', client: 'codex' },
      { presentation: 'drawer' },
    );
  });

  it('rejects arbitrary paths, plugin targets, and unsafe package IDs in isValidStudioSystemTarget', () => {
    expect(isValidStudioSystemTarget({ kind: 'account.connections', tab: 'connect', client: 'agy' })).toBe(true);
    expect(isValidStudioSystemTarget({ kind: 'admin.mcp' })).toBe(true);
    expect(isValidStudioSystemTarget({ kind: 'marketplace.package', packageId: '@kb-labs/agents' })).toBe(true);

    expect(isValidStudioSystemTarget(null)).toBe(false);
    expect(isValidStudioSystemTarget('/admin/platform/mcp')).toBe(false);
    expect(isValidStudioSystemTarget({ kind: 'plugin.navigate', pluginId: 'other' })).toBe(false);
    expect(isValidStudioSystemTarget({ kind: 'account.connections', tab: 'evil' })).toBe(false);
    expect(isValidStudioSystemTarget({ kind: 'account.connections', client: 'bash' })).toBe(false);
    expect(isValidStudioSystemTarget({ kind: 'marketplace.package', packageId: '../etc/passwd' })).toBe(false);
    expect(isValidStudioSystemTarget({ kind: 'marketplace.package', packageId: 'foo/bar/baz' })).toBe(false);
  });
});
