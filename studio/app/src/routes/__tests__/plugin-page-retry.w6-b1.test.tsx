/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PageContainer } from '../../../../federation/src/page-container';

const loader = vi.hoisted(() => ({ ready: false, calls: 0 }));
vi.mock('../../../../federation/src/widget-loader.js', () => ({
  loadPageComponent: async () => {
    loader.calls += 1;
    if (!loader.ready) throw new Error('Remote unavailable');
    return { default: () => <div>Recovered plugin page</div> };
  },
}));

afterEach(() => {
  cleanup();
  loader.ready = false;
  loader.calls = 0;
});

describe('contributed page load retry', () => {
  // case: S-363.7
  it('keeps the host shell visible and retries a failed remote page after recovery', async () => {
    render(<><nav aria-label="Workspace"><a href="/">Home</a></nav><PageContainer
      remoteName="retryFixture" entry="./Page" remoteEntryUrl="/retry.js" pageId="retry.page" pluginId="retry-fixture" projectId="project-a"
    /></>);
    expect(screen.getByRole('navigation', { name: 'Workspace' })).toBeTruthy();
    await screen.findByText('Plugin unavailable');
    expect(screen.getByText(/KB_RUNTIME_UNEXPECTED/)).toBeDefined();
    expect(screen.queryByText('Remote unavailable')).toBeNull();
    loader.ready = true;
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    await screen.findByText('Recovered plugin page');
    expect(loader.calls).toBe(2);
    expect(screen.getByRole('navigation', { name: 'Workspace' })).toBeTruthy();
  });
});
