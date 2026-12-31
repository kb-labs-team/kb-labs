// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Turn } from '../../../contracts/turn.js';
import { LocalPluginOffer } from '../LocalPluginOffer.js';

const request = vi.hoisted(() => vi.fn());

vi.mock('@kb-labs/sdk/studio', () => ({
  studioFetch: request,
  usePluginI18n: () => ({ t: (_key: string, _args: unknown, fallback: string) => fallback }),
  UIButton: ({ children, disabled, onClick }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" disabled={disabled} onClick={onClick}>{children}</button>
  ),
}));

const baseReview = {
  builtAt: 150,
  finishedAt: 160,
  id: 'notes-plugin',
  version: '2.1.0',
  route: '/p/notes-plugin',
  path: '/project/.kb/plugins/notes-plugin',
  permissions: {
    fs: { read: ['src/**'], write: 'dist/**' },
    net: true,
  },
  linked: false,
};

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: 'turn-1',
    type: 'assistant',
    status: 'completed',
    sequence: 1,
    startedAt: new Date(100).toISOString(),
    completedAt: new Date(200).toISOString(),
    metadata: {
      agentId: 'native',
      projectRootChanges: true,
      fileChanges: [
        {
          changeId: 'c1',
          filePath: '.kb/plugins/notes-plugin/src/page.tsx',
          operation: 'write',
          timestamp: '',
          isNew: true,
          sizeAfter: 42,
        },
      ],
    },
    steps: [
      {
        id: 'build-1',
        type: 'tool_use',
        toolName: 'shell_exec',
        timestamp: '',
        status: 'done',
        success: true,
        input: { cwd: baseReview.path, command: 'npm run build' },
      },
    ],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  request.mockReset();
  vi.useRealTimers();
});

describe('LocalPluginOffer', () => {
  it('renders plugin metadata, formatted permissions, and supports dismissing', async () => {
    request.mockResolvedValueOnce(baseReview);
    render(<LocalPluginOffer projectId="proj-1" slug="notes-plugin" turn={makeTurn()} />);

    expect(await screen.findByText('notes-plugin')).toBeInTheDocument();
    expect(screen.getByText('v2.1.0 · proj-1')).toBeInTheDocument();
    expect(screen.getByText(baseReview.path)).toBeInTheDocument();
    expect(screen.getByText(/read src\/\*\* · write "dist\/\*\*"/)).toBeInTheDocument();
    expect(screen.getByText('true')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('region', { name: 'Plugin activation' })).toBeNull();
  });

  it('shows Open plugin immediately when already linked and visible in registry', async () => {
    request
      .mockResolvedValueOnce({ ...baseReview, linked: true })
      .mockResolvedValueOnce({ plugins: [{ pluginId: baseReview.id, pages: [{ route: baseReview.route }] }] });

    render(<LocalPluginOffer projectId="proj-1" slug="notes-plugin" turn={makeTurn()} />);

    const link = await screen.findByRole('link', { name: 'Open plugin' });
    expect(link).toHaveAttribute('href', baseReview.route);
    expect(screen.queryByRole('button', { name: 'Connect plugin' })).toBeNull();
  });

  it('stays hidden on fetch error, out-of-turn timestamps, or mismatched slug', async () => {
    request.mockRejectedValueOnce(new Error('not ready'));
    await act(async () => {
      render(<LocalPluginOffer projectId="proj-1" slug="notes-plugin" turn={makeTurn()} />);
    });
    expect(screen.queryByRole('region', { name: 'Plugin activation' })).toBeNull();
    cleanup();

    request.mockResolvedValueOnce({ ...baseReview, builtAt: 50 });
    await act(async () => {
      render(<LocalPluginOffer projectId="proj-1" slug="notes-plugin" turn={makeTurn()} />);
    });
    expect(screen.queryByRole('region', { name: 'Plugin activation' })).toBeNull();
    cleanup();

    request.mockResolvedValueOnce(baseReview);
    await act(async () => {
      render(<LocalPluginOffer projectId="proj-1" slug="other-slug" turn={makeTurn()} />);
    });
    expect(screen.queryByRole('region', { name: 'Plugin activation' })).toBeNull();
  });

  it('rejects connect when review changed or link identity mismatches', async () => {
    request
      .mockResolvedValueOnce(baseReview)
      .mockResolvedValueOnce({ ...baseReview, version: '2.2.0' });

    render(<LocalPluginOffer projectId="proj-1" slug="notes-plugin" turn={makeTurn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect plugin' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Plugin changed');
    expect(screen.getByText('v2.2.0 · proj-1')).toBeInTheDocument();
    cleanup();

    request.mockReset();
    request
      .mockResolvedValueOnce(baseReview)
      .mockResolvedValueOnce(baseReview)
      .mockResolvedValueOnce({ id: 'wrong-id' });

    render(<LocalPluginOffer projectId="proj-1" slug="notes-plugin" turn={makeTurn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect plugin' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unexpected package identity');
  });

  it('links once, grants project trust, polls registry, and handles missing registry entry', async () => {
    request
      .mockResolvedValueOnce(baseReview)
      .mockResolvedValueOnce(baseReview)
      .mockResolvedValueOnce({ id: baseReview.id })
      .mockRejectedValueOnce(new Error('Trust denied'))
      .mockResolvedValueOnce({ ...baseReview, linked: true })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ plugins: [{ pluginId: baseReview.id, pages: [{ route: baseReview.route }] }] });

    render(<LocalPluginOffer projectId="proj-1" slug="notes-plugin" turn={makeTurn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect plugin' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Trust denied');

    fireEvent.click(screen.getByRole('button', { name: 'Connect plugin' }));
    const link = await screen.findByRole('link', { name: 'Open plugin' });
    expect(link).toHaveAttribute('href', baseReview.route);
    expect(request.mock.calls.filter(([url]) => String(url).endsWith('/link'))).toHaveLength(1);
    cleanup();

    vi.useFakeTimers();
    request.mockReset();
    request.mockImplementation(async (url: string) => {
      if (url.startsWith('/v1/plugins/local-review')) {
        return { ...baseReview, linked: true };
      }
      if (url === '/v1/marketplace/trust/grant') {
        return {};
      }
      return { plugins: [] };
    });

    await act(async () => {
      render(<LocalPluginOffer projectId="proj-1" slug="notes-plugin" turn={makeTurn()} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect plugin' }));
    });
    for (let i = 0; i < 16; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(750);
      });
    }
    vi.useRealTimers();
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('not in the project registry yet');
    });
  });
});
