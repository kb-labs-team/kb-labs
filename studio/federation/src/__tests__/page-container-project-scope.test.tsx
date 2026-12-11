import React, { useState } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loadPageComponent } = vi.hoisted(() => ({
  loadPageComponent: vi.fn(),
}));

vi.mock('../widget-loader.js', () => ({ loadPageComponent }));
vi.mock('antd', () => ({ ConfigProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../page-error-boundary.js', () => ({
  PageErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../plugin-error-ui.js', () => ({ PluginErrorUI: () => null }));
vi.mock('@kb-labs/studio-ui-kit', () => ({
  UICard: ({ children }: { children: React.ReactNode }) => children,
  UISkeleton: () => null,
}));
vi.mock('@kb-labs/studio-event-bus', () => ({
  EventBusProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import { PageContainer } from '../page-container.js';

function StatefulPluginPage() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount((value) => value + 1)}>Local state: {count}</button>;
}

describe('PageContainer project scope lifecycle', () => {
  beforeEach(() => {
    loadPageComponent.mockReset();
    loadPageComponent.mockResolvedValue({ default: StatefulPluginPage });
  });

  // S-337.2: changing the selected project must discard plugin-local conversation state.
  it('resets plugin page state when the selected project changes', async () => {
    const props = {
      remoteName: 'agents',
      entry: './AgentsPage',
      pageId: 'agent',
      pluginId: '@kb-labs/agents',
    };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<PageContainer {...props} projectId="project-a" />);
      await Promise.resolve();
    });
    expect(container.querySelector('button')?.textContent).toBe('Local state: 0');

    await act(async () => {
      container.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('button')?.textContent).toBe('Local state: 1');

    await act(async () => {
      root.render(<PageContainer {...props} projectId="project-b" />);
      await Promise.resolve();
    });
    expect(container.querySelector('button')?.textContent).toBe('Local state: 0');

    await act(async () => root.unmount());
    container.remove();
  });
});
