/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PageContainer, resetFederation } from '@kb-labs/studio-federation';

const loader = vi.hoisted(() => ({ ready: false, calls: 0 }));
vi.mock('@module-federation/runtime', () => ({
  init: vi.fn(),
  registerRemotes: vi.fn(),
  loadRemote: async () => {
    loader.calls += 1;
    if (!loader.ready) {
      throw new Error('Remote unavailable');
    }
    return { default: () => <div>Recovered plugin page</div> };
  },
}));

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetFederation();
  loader.ready = false;
  loader.calls = 0;
});

describe('contributed page load retry', () => {
  // case: S-363.7
  it('keeps the host shell visible and retries a failed remote page after recovery', async () => {
    vi.useFakeTimers();
    render(<><nav aria-label="Workspace"><a href="/">Home</a></nav><PageContainer
      remoteName="retryFixture" entry="./Page" remoteEntryUrl="/retry.js" pageId="retry.page" pluginId="retry-fixture" projectId="project-a"
    /></>);
    expect(screen.getByRole('navigation', { name: 'Workspace' })).toBeTruthy();
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(screen.getByText('Plugin unavailable')).toBeDefined();
    expect(screen.getByText(/KB_RUNTIME_UNEXPECTED/)).toBeDefined();
    expect(screen.queryByText('Remote unavailable')).toBeNull();
    expect(loader.calls).toBe(3);
    loader.ready = true;
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(screen.getByText('Recovered plugin page')).toBeDefined();
    expect(loader.calls).toBe(4);
    expect(screen.getByRole('navigation', { name: 'Workspace' })).toBeTruthy();
  });
});
